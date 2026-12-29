// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The bots' LIVE orders over a restart of KERF (`bot_memory.rs` keeps the file).
//!
//! * At the start the desk knows again whose each order is. Then it reads what happened while KERF was
//!   closed: the fills, and the orders that rest on the markets the bots traded. Until that is read a bot's
//!   actions and its reads of the account wait (`EARLY_WAIT_MS`), so no bot is told "no such order" of an
//!   order that rests.
//! * An exit is confirmed by the exchange: when the desk knows of nothing left, the orders and the positions
//!   are read, and only an answer without any of the bot's is `confirmed`.
//! * A signed request taken before the restart is not carried out again.

use super::*;
use crate::bot_memory::{BotFill, BotMemory, Order};
use crate::bots::BotGrant;

/// How long a bot's request waits for the desk to have read the account after a start.
const EARLY_WAIT_MS: u64 = 10_000;
const MAX_EARLY: usize = 256;
/// The pause after a read of the exchange that failed.
const ASK_AGAIN_MS: u64 = 1_000;
/// A node of the exchange may answer with a wallet this much older than the last fill.
const WALLET_LAGS_MS: u64 = 10_000;
/// The fills of this long before the start are read for the bots' `userFills`.
const PAST_MS: u64 = 86_400_000;
/// The mark "every fill up to here is read" is moved at most this often.
const MARK_EVERY_MS: u64 = 600_000;
/// The clock of the exchange and ours may differ, and an answer may lag: reads overlap by this much.
const OVERLAP_MS: u64 = 60_000;

/// A request that came before the desk knew the account.
pub(super) enum Early {
    Action {
        grant: BotGrant,
        action: Value,
        cap_usd: f64,
        request: Option<String>,
    },
    Info {
        grant: BotGrant,
        body: Value,
    },
}

/// What happened while KERF was closed: read, being read, or not yet.
#[derive(Default)]
pub(super) struct Recall {
    /// the read is owed (a LIVE desk that has orders of bots in its file)
    owed: bool,
    asking: bool,
    next_ms: u64,
    /// the bots' fills of the time KERF was closed, oldest first
    past: Vec<UserFill>,
    /// the bots' orders of earlier runs, as the file had them at the start
    earlier: HashSet<Cloid>,
    /// from when on the time KERF was closed is read
    from_ms: u64,
    /// fills of those orders the exchange listed before the read was in: counted with it
    listed: Vec<UserFill>,
    early: Vec<(u64, Early, Reply)>,
    marked_ms: u64,
}

pub struct BotPast {
    asked_ms: u64,
    /// none: the read failed
    fills: Option<Vec<UserFill>>,
    /// false: there were more fills than one read takes
    whole: bool,
    orders: Option<Vec<OrderView>>,
    dexs: HashSet<String>,
}

pub struct BotExitRead {
    exit: u64,
    asked_ms: u64,
    /// the orders that rest and the positions by market; none: the read failed
    found: Option<(Vec<OrderView>, HashMap<String, Decimal>)>,
}

/// The orders that rest on these dexes. `leaving`: a bot's way out waits for them.
async fn orders_on(
    client: &HlClient,
    user: &str,
    dexs: &[String],
    leaving: bool,
) -> Option<Vec<OrderView>> {
    let mut orders = Vec::new();
    for dex in dexs {
        let body = json!({ "type": "frontendOpenOrders", "user": user, "dex": dex });
        let raw = match leaving {
            true => client.info_position::<Value>(body).await.ok()?,
            false => client.info_money::<Value>(body).await.ok()?,
        };
        orders.extend(raw.as_array()?.iter().map(order_view_from_wire));
    }
    Some(orders)
}

impl Core {
    /// Opens the file of the bots' orders at the start of a LIVE desk (PAPER keeps none).
    pub(super) fn bot_open_memory(&mut self) {
        let (ExecMode::Live, Some(user)) = (self.exec_mode, self.user) else {
            return;
        };
        let path = crate::journal::desk_file(
            &self.cfg.dir(),
            "bots-orders",
            "jsonl",
            &self.network.to_string(),
            false,
            Some(&user.to_hex()),
        );
        self.bot_remember(BotMemory::open(&path, now_ms()));
    }

    fn bot_remember(&mut self, memory: BotMemory) {
        let mut last = 0;
        for (cloid, order) in &memory.orders {
            let own = order.own.as_deref().and_then(Cloid::from_hex);
            self.bots.cloids.insert(*cloid, (order.bot, own));
            if let Some(mid) = order.mid {
                self.bots.decided.insert(*cloid, mid);
            }
            for oid in &order.was {
                self.bots.oversize.stands_for(*oid, *cloid);
            }
            if order.exit {
                self.bots.exit_cloids.insert(*cloid);
            } else if let Some((0, bots_desk::BOT_LEG, seq)) = parse_cloid(cloid) {
                last = last.max(seq & 0xffff_ffff_ffff);
            }
        }
        self.bots.next = last;
        self.bots.net = memory.net();
        self.bots.recall.owed = !memory.orders.is_empty();
        self.bots.recall.earlier = memory.orders.keys().copied().collect();
        if let Some(problem) = &memory.problem {
            self.alert(AlertLevel::Critical, "", problem.clone());
        }
        self.bots.memory = memory;
        if !self.bots.recall.owed {
            self.bot_accounts_restore();
        }
    }

    /// The bot an order belongs to: by the list, or by KERF's own cloid, which carries the number.
    /// What bots have on the exchange that a switch of the desk away from LIVE would leave
    /// without anybody who can take it off: (count, the words for one, the words for many).
    pub(super) fn bot_switch_blockers(&self) -> [(usize, &'static str, &'static str); 3] {
        let resting = self
            .orders_view()
            .iter()
            .filter(|o| o.cloid.is_some_and(|c| self.bot_owner(&c).is_some()))
            .count();
        [
            (
                resting,
                "1 resting order of a bot (stop it in Bots, F8)",
                "resting orders of bots (stop them in Bots, F8)",
            ),
            (
                self.bots.in_flight(),
                "1 order of a bot on its way to the exchange",
                "orders of bots on their way to the exchange",
            ),
            (
                self.bots.accounts.book.held_rows(),
                "1 position of a bot (stop it with Close in Bots, F8)",
                "positions of bots (stop them with Close in Bots, F8)",
            ),
        ]
    }

    /// `kerfHeld`: everything a bot still has in this world, on every dex: what a move to another world, a change of
    /// its markets and Chaos must find gone. A work with its quote pulled has no order on the book and is counted, and
    /// so is an order whose answer has not come.
    pub(super) fn bot_held_view(&mut self, bot: u32, now: u64) -> Result<Value, String> {
        if !self.bot_ready() {
            return Err(
                "the desk is still reading what the bots hold on the exchange: try again in a few seconds"
                    .into(),
            );
        }
        self.bot_wall_look(now);
        let resting = self.bot_exit_orders(bot, &[]);
        let shown: HashSet<Cloid> = resting.iter().filter_map(|o| o.cloid).collect();
        let waiting = self.bots.orders_waiting(bot);
        let sending = waiting.len()
            + self.bots.parked_of(bot)
            + self.bots.wall.unsettled(bot, &shown, |cloid, req| {
                req.is_some_and(|req| waiting.contains(&req)) || self.bots.works.reserves(cloid)
            });
        let mut positions = Vec::new();
        for ((_, coin), v) in self.bots.net.iter().filter(|((b, _), _)| *b == bot) {
            if !v.is_zero() && !self.is_pair(coin) {
                positions.push(self.display_name(coin));
            }
        }
        let mut spot: Vec<String> = self
            .bot_spot_left(bot, &[])
            .iter()
            .map(|(coin, _)| self.display_name(coin))
            .collect();
        positions.sort();
        spot.sort();
        Ok(crate::bot_held::Held {
            orders: resting.len(),
            opening: resting.iter().filter(|o| !o.reduce_only).count(),
            sending,
            positions,
            spot,
            works: self.bot_works_named(bot),
        }
        .view())
    }

    /// A spot pair; one the desk's list does not name yet is known by its form.
    fn is_pair(&self, coin: &str) -> bool {
        !self.is_perp(coin) || coin.starts_with('@') || coin.contains('/')
    }

    /// The tokens of spot pairs a bot holds, worth an order or more, on the markets named (none: all): what it bought and
    /// did not sell, no more than the wallet has. A wallet read asked for less than [`WALLET_LAGS_MS`] after the desk
    /// heard of the bot's last buy may be from before it, and is not believed.
    pub(super) fn bot_spot_left(&self, bot: u32, coins: &[String]) -> Vec<(String, Decimal)> {
        let mut mine: Vec<String> = self
            .bots
            .wall
            .coins(bot)
            .into_iter()
            .map(String::from)
            .collect();
        let net = self.bots.net.keys().filter(|(b, _)| *b == bot);
        mine.extend(net.map(|(_, coin)| coin.clone()));
        mine.sort();
        mine.dedup();
        mine.retain(|coin| {
            let named = coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin));
            named && self.is_pair(coin)
        });
        mine.into_iter()
            .filter_map(|coin| {
                let bought = self.bot_ledger(bot, &coin);
                let left = match self.bot_wallet(bot, &coin) {
                    Some(wallet) => bought.min(wallet),
                    None => bought,
                };
                if left <= Decimal::ZERO {
                    return None;
                }
                // less than the exchange takes an order for cannot be sold: it holds nobody
                let worth = self.market_usd(&coin, to_f64(left), Written::market(false, None));
                worth
                    .is_none_or(|usd| usd >= hl_engines::MIN_ORDER_NOTIONAL)
                    .then_some((coin, left))
            })
            .collect()
    }

    /// The tokens of a spot pair in the wallet; none: the desk cannot say, or its last read may be from before a buy.
    fn bot_wallet(&self, bot: u32, coin: &str) -> Option<Decimal> {
        let base = &self.universe.get(coin)?.base;
        if self.exec_mode == ExecMode::Paper {
            return Some(self.paper.spot_token(coin).total);
        }
        if !self.bots.wall.coming(bot, coin, true).is_zero() {
            return None;
        }
        // Both moments are this desk's clock: when it heard of the bot's last buy there, and when it asked for the
        // wallet. (It was the exchange's time of the fill against this machine's clock: on a machine whose clock runs
        // 10 s ahead a wallet read before the buy looked late enough, the tokens just bought were "not in the
        // wallet", and the exit left them without a word.) A buy of an earlier session was heard before this one began.
        let heard = (bot, coin.to_string());
        let heard = self.bots.bought_heard.get(&heard);
        let bought = heard.copied().unwrap_or(self.started_ms);
        let balance = self.balance.as_ref()?;
        if self.balance_requested_ms < bought.saturating_add(WALLET_LAGS_MS) {
            return None;
        }
        let total = balance.spot.iter().find(|t| t.coin == *base);
        Some(total.map_or(Decimal::ZERO, |t| px::from_f64(t.total)))
    }

    pub(super) fn bot_owner(&self, cloid: &Cloid) -> Option<u32> {
        if let Some((bot, _)) = self.bots.cloids.get(cloid) {
            return Some(*bot);
        }
        Self::bot_in_cloid(cloid)
    }

    /// The bot an order of a bot names in its cloid; the desk may have forgotten the order.
    pub(super) fn bot_in_cloid(cloid: &Cloid) -> Option<u32> {
        match parse_cloid(cloid) {
            Some((0, bots_desk::BOT_LEG, seq)) => Some((seq >> 48) as u32),
            _ => None,
        }
    }

    /// Whether the bots trade on the exchange itself, so that it can be asked.
    pub(super) fn bot_asks_exchange(&self) -> bool {
        self.exec_mode == ExecMode::Live && !self.offline && self.user.is_some()
    }

    /// Whether the desk knows the account well enough to speak of a bot's orders.
    pub(super) fn bot_ready(&self) -> bool {
        !self.bot_asks_exchange() || (!self.bots.recall.owed && self.startup_orders_ms != 0)
    }

    pub(super) fn bot_early(&mut self, what: Early, reply: Reply) {
        if self.bots.recall.early.len() >= MAX_EARLY {
            let _ = reply.send(Err("KERF is still reading the account: ask again".into()));
            return;
        }
        self.bots
            .recall
            .early
            .push((now_ms() + EARLY_WAIT_MS, what, reply));
    }

    /// One `exchange` action of a bot, with the mark of its signed request.
    pub(super) fn bot_action_of(
        &mut self,
        grant: BotGrant,
        action: Value,
        cap_usd: f64,
        request: Option<String>,
        reply: Reply,
    ) {
        if !self.bot_ready() {
            let what = Early::Action {
                grant,
                action,
                cap_usd,
                request,
            };
            self.bot_early(what, reply);
            return;
        }
        if let Some(key) = request {
            if !self.bots.memory.note_request(grant.id, &key, now_ms()) {
                let _ = reply.send(Ok(json!({ "status": "err",
                    "response": "this signed request (the same nonce) reached KERF before it was restarted and is not carried out again: check orderStatus by cloid" })));
                return;
            }
        }
        self.bot_action(grant, action, cap_usd, reply);
    }

    pub(super) fn bot_recall_tick(&mut self, now: u64) {
        self.bots.memory.tick(now);
        if self.bots.recall.owed
            && !self.bots.recall.asking
            && now >= self.bots.recall.next_ms
            && self.bot_asks_exchange()
        {
            self.bot_ask_past(now);
        }
        if self.bots.recall.early.is_empty() {
            return;
        }
        let ready = self.bot_ready();
        for (until, what, reply) in std::mem::take(&mut self.bots.recall.early) {
            if !ready && now < until {
                self.bots.recall.early.push((until, what, reply));
                continue;
            }
            if !ready {
                let _ = reply.send(Err(
                    "KERF has not read the account after its start yet, so it cannot speak of this bot's orders: ask again".into(),
                ));
                continue;
            }
            match what {
                Early::Action {
                    grant,
                    action,
                    cap_usd,
                    request,
                } => self.bot_action_of(grant, action, cap_usd, request, reply),
                Early::Info { grant, body } => self.bot_info(grant, body, reply),
            }
        }
    }

    /// The dexes of these markets; none named: those of the bots' known orders and the main one.
    fn bot_dexs(&self, bot: Option<u32>, coins: &[String]) -> Vec<String> {
        let dex = |coin: &str| hip3::split_coin(coin).0.to_string();
        let mut dexs: Vec<String> = if coins.is_empty() {
            self.bots
                .memory
                .orders
                .values()
                .filter(|o| bot.is_none_or(|b| b == o.bot))
                .map(|o| dex(&o.coin))
                .chain(
                    self.bots
                        .net
                        .keys()
                        .filter(|(b, _)| bot.is_none_or(|x| x == *b))
                        .map(|(_, coin)| dex(coin)),
                )
                .chain([String::new()])
                .collect()
        } else {
            coins.iter().map(|c| dex(c)).collect()
        };
        dexs.sort();
        dexs.dedup();
        dexs
    }

    fn bot_ask_past(&mut self, now: u64) {
        let Some(user) = self.user.map(|u| u.to_hex()) else {
            return;
        };
        let Some(known) = self.bots.memory.read_from_ms() else {
            self.bots.recall.owed = false;
            return;
        };
        self.bots.recall.asking = true;
        let from = known
            .saturating_sub(OVERLAP_MS)
            .min(now.saturating_sub(PAST_MS));
        self.bots.recall.from_ms = from;
        let dexs = self.bot_dexs(None, &[]);
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let orders = orders_on(&client, &user, &dexs, false).await;
            let mut pages = FillPages::new(from);
            let mut failed = orders.is_none();
            while let (false, Some(start)) = (failed, pages.next_start()) {
                let body = json!({ "type": "userFillsByTime", "user": user, "startTime": start, "aggregateByTime": false });
                match client.info_money::<Vec<UserFill>>(body).await {
                    Ok(page) => pages.take(page),
                    Err(_) => failed = true,
                }
            }
            let whole = pages.complete;
            let _ = tx.send(CoreMsg::BotPast(BotPast {
                asked_ms: now,
                fills: (!failed).then_some(pages.fills),
                whole,
                orders,
                dexs: dexs.into_iter().collect(),
            }));
        });
    }

    /// What happened to the bots' orders while KERF was closed.
    pub(super) fn bot_past(&mut self, past: BotPast) {
        let now = now_ms();
        self.bots.recall.asking = false;
        let (Some(mut fills), Some(orders)) = (past.fills, past.orders) else {
            self.bots.recall.next_ms = now + ASK_AGAIN_MS;
            return;
        };
        let started = self.started_ms;
        // what was read is what was read, whatever this machine's clock says of its times; a fill the desk has heard
        // itself (it came on the stream) is counted already
        fills.append(&mut self.bots.recall.listed);
        let heard: HashSet<u64> = self.fill_journal.iter().map(|f| f.tid).collect();
        fills.retain(|f| {
            let cloid = f.cloid.as_deref().and_then(Cloid::from_hex);
            !heard.contains(&f.tid) && cloid.is_some_and(|c| self.bot_owner(&c).is_some())
        });
        fills.sort_by_key(|f| (f.time, f.tid));
        fills.dedup_by_key(|f| f.tid);
        let mut found = 0;
        for fill in &fills {
            let Some(cloid) = fill.cloid.as_deref().and_then(Cloid::from_hex) else {
                continue;
            };
            let Some(bot) = self.bot_owner(&cloid) else {
                continue;
            };
            self.seen_tids.insert(fill.tid);
            let in_usd = fill.fee_token.as_deref().is_none_or(|t| t == "USDC");
            let row = BotFill {
                tid: fill.tid,
                oid: fill.oid,
                bot,
                cloid: cloid.to_hex(),
                coin: fill.coin.clone(),
                buy: fill.is_buy(),
                px: fill.px,
                sz: fill.sz,
                crossed: fill.crossed,
                fee: if in_usd { to_f64(fill.fee) } else { 0.0 },
                builder_fee: fill.builder_fee.map_or(0.0, to_f64),
                pnl: fill.closed_pnl.map_or(0.0, to_f64),
                t: fill.time,
            };
            let signed = row.signed();
            if self.bots.memory.note_fill(row) {
                found += 1;
                self.bot_net_change(bot, &fill.coin, signed);
            }
        }
        // an order of the file that rests no more has ended
        let resting: HashSet<Cloid> = orders.iter().filter_map(|o| o.cloid).collect();
        let gone: Vec<Cloid> = self
            .bots
            .memory
            .orders
            .iter()
            .filter(|(cloid, order)| {
                order.t.saturating_add(OVERLAP_MS) < past.asked_ms
                    && !resting.contains(cloid)
                    && past.dexs.contains(hip3::split_coin(&order.coin).0)
            })
            .map(|(cloid, _)| *cloid)
            .collect();
        for cloid in gone {
            self.bots.memory.note_end(cloid, now);
        }
        let mut rest = 0;
        for order in orders {
            let mine = order.cloid.and_then(|c| self.bot_owner(&c)).is_some();
            if mine && !self.closed_since(order.oid, past.asked_ms) {
                rest += 1;
                if !self.live_orders.contains_key(&order.oid) {
                    self.live_orders.insert(order.oid, order);
                }
            }
        }
        self.bots.recall.past = fills;
        self.bots.recall.owed = false;
        self.bot_accounts_restore();
        self.bots
            .memory
            .note_read(past.asked_ms.min(started).saturating_sub(OVERLAP_MS));
        if !past.whole {
            self.alert(
                AlertLevel::Critical,
                "",
                "the account made more fills than one read takes while KERF was closed: the positions counted for the bots may be short of some, check them before a bot goes on".into(),
            );
        } else if found + rest > 0 {
            self.alert(
                AlertLevel::Info,
                "",
                format!("bots: {rest} order(s) of an earlier run still rest, {found} fill(s) happened while KERF was closed"),
            );
        }
    }

    /// For a fill of an order of an earlier run of a bot: whether it is counted, or will be when the read of the time
    /// KERF was closed is in. None: no such order.
    pub(super) fn bot_past_has(&mut self, cloid: &Cloid, fill: &UserFill) -> Option<bool> {
        let recall = &mut self.bots.recall;
        if !recall.earlier.contains(cloid) {
            return None;
        }
        if self.bots.memory.knows(fill.tid) {
            return Some(true);
        }
        if recall.owed {
            recall.listed.push(fill.clone());
            return Some(true);
        }
        Some(fill.time < recall.from_ms)
    }

    /// Whether the stream told an order closed after `asked_ms`: a read asked for then may still list it.
    fn closed_since(&self, oid: u64, asked_ms: u64) -> bool {
        self.listed_but_closed(oid, asked_ms)
    }

    /// A complete read of the account's fills up to `asked_ms` (a re-sync).
    pub(super) fn bot_fills_read(&mut self, asked_ms: u64) {
        if !self.bots.recall.owed
            && asked_ms.saturating_sub(self.bots.recall.marked_ms) >= MARK_EVERY_MS
        {
            self.bots.recall.marked_ms = asked_ms;
            self.bots
                .memory
                .note_read(asked_ms.saturating_sub(OVERLAP_MS));
        }
    }

    /// Writes an order down before it is sent. An order that cannot be written down is not sent, unless
    /// it can only close.
    pub(super) fn bot_note_order(
        &mut self,
        bot: u32,
        cloid: Cloid,
        own: Option<Cloid>,
        cmd: &ExecCmd,
        reduce_only: bool,
        now: u64,
    ) -> Result<(), String> {
        let coin = match cmd {
            ExecCmd::Place { coin, .. } | ExecCmd::PlaceTrigger { coin, .. } => coin.clone(),
            _ => return Ok(()),
        };
        let order = Order {
            cloid: cloid.to_hex(),
            bot,
            own: own.map(|c| c.to_hex()),
            coin,
            mid: self.bots.decided.get(&cloid).copied(),
            exit: false,
            builder: self.bot_builder_of(Some(cloid)).map(|(b, _)| b.clone()),
            was: self.bots.oversize.replaces.clone(),
            kind: super::bots_desk::kind_of(cmd, self.bot_limit_trigger(Some(cloid))),
            t: now,
        };
        self.bot_keep_kind(cloid, order.kind.as_ref());
        match self.bots.memory.note_order(cloid, order) {
            Err(e) if !reduce_only => Err(format!(
                "not sent: KERF could not write down whose order this is ({e})"
            )),
            _ => Ok(()),
        }
    }

    /// Writes down the closing order of an exit; an exit goes on without it.
    pub(super) fn bot_note_close(&mut self, bot: u32, cloid: Cloid, coin: &str, now: u64) {
        let order = Order {
            cloid: cloid.to_hex(),
            bot,
            own: None,
            coin: coin.to_string(),
            mid: self.books.get(coin).and_then(|b| b.mid()),
            exit: true,
            builder: None,
            was: Vec::new(),
            kind: Some(crate::bot_memory::Kind {
                tif: Some("Ioc".into()),
                reduce: true,
                trigger: None,
            }),
            t: now,
        };
        self.bot_keep_kind(cloid, order.kind.as_ref());
        let _ = self.bots.memory.note_order(cloid, order);
    }

    pub(super) fn bot_order_ended(&mut self, cloid: Option<&str>, now: u64) {
        if let Some(cloid) = cloid.and_then(Cloid::from_hex) {
            self.bots.memory.note_end(cloid, now);
        }
    }

    /// Writes a fill of a bot down; false: it was counted already (by the read after a start).
    pub(super) fn bot_note_fill(&mut self, bot: u32, fill: &Fill) -> bool {
        if !self.bots.memory.keeps() {
            return true;
        }
        let realized = self
            .fill_journal
            .back()
            .filter(|f| f.tid == fill.tid)
            .map_or(0.0, |f| f.hl.closed_pnl);
        self.bots.memory.note_fill(BotFill {
            tid: fill.tid,
            oid: fill.oid,
            bot,
            cloid: fill.cloid.map(|c| c.to_hex()).unwrap_or_default(),
            coin: fill.coin.clone(),
            buy: fill.is_buy,
            px: fill.px,
            sz: fill.sz,
            crossed: fill.crossed,
            fee: fill.fee.unwrap_or(0.0),
            builder_fee: fill.builder_fee.unwrap_or(0.0),
            pnl: realized,
            t: if fill.time_ms > 0 {
                fill.time_ms
            } else {
                now_ms()
            },
        })
    }

    // ---- an exit asks the exchange ----

    /// Asks the exchange what is left of the bot of an exit. False: nothing to ask (it was asked, or the
    /// simulator is the exchange).
    pub(super) fn bot_exit_ask(&mut self, id: u64, now: u64) -> bool {
        if !self.bot_asks_exchange() {
            return false;
        }
        let Some((bot, coins)) = self
            .bots
            .exits
            .get(&id)
            .filter(|e| !e.checked)
            .map(|e| (e.bot, e.coins.clone()))
        else {
            return false;
        };
        let Some(user) = self.user.map(|u| u.to_hex()) else {
            return false;
        };
        let dexs = self.bot_dexs(Some(bot), &coins);
        if let Some(exit) = self.bots.exits.get_mut(&id) {
            exit.asking = true;
        }
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let read = async {
                let orders = orders_on(&client, &user, &dexs, true).await?;
                let mut held = HashMap::new();
                for dex in &dexs {
                    let body = json!({ "type": "clearinghouseState", "user": user, "dex": dex });
                    let state = client.info_position::<Value>(body).await.ok()?;
                    for row in state["assetPositions"].as_array()? {
                        let position = &row["position"];
                        if let (Some(coin), Some(size)) =
                            (position["coin"].as_str(), position["szi"].as_str())
                        {
                            held.insert(coin.to_string(), Decimal::from_str(size).ok()?);
                        }
                    }
                }
                Some((orders, held))
            };
            let found = read.await;
            let _ = tx.send(CoreMsg::BotExitRead(BotExitRead {
                exit: id,
                asked_ms: now,
                found,
            }));
        });
        true
    }

    /// What the exchange says is left of the bot of an exit: nothing (the exit is confirmed), or orders
    /// and positions the desk goes on with.
    pub(super) fn bot_exit_read(&mut self, read: BotExitRead) {
        let now = now_ms();
        let Some((bot, coins, keep_closing)) = self
            .bots
            .exits
            .get(&read.exit)
            .map(|e| (e.bot, e.coins.clone(), e.keep_closing))
        else {
            return;
        };
        let Some((orders, mut held)) = read.found else {
            if let Some(exit) = self.bots.exits.get_mut(&read.exit) {
                exit.asking = false;
                exit.next_ms = now + ASK_AGAIN_MS;
                if exit.notes.len() < 8 {
                    exit.notes
                        .push("the exchange did not answer what is left of the bot".into());
                }
            }
            self.bot_exit_step(read.exit, now);
            return;
        };
        let mut left = false;
        for order in orders {
            let inside = coins.is_empty()
                || coins
                    .iter()
                    .any(|c| crate::bots::same_market(c, &order.coin));
            let mine = order.cloid.and_then(|c| self.bot_owner(&c)) == Some(bot);
            if inside && mine && !self.closed_since(order.oid, read.asked_ms) {
                left |= !(keep_closing && order.reduce_only);
                if !self.live_orders.contains_key(&order.oid) {
                    self.live_orders.insert(order.oid, order);
                }
            }
        }
        // a market of the bot the exchange names no position on is flat
        for (owner, coin) in self.bots.net.keys() {
            let spot = self.universe.get(coin).is_some_and(|m| m.is_spot());
            if *owner == bot && !spot {
                held.entry(coin.clone()).or_insert(Decimal::ZERO);
            }
        }
        // closing orders the exchange refused: what the account holds there says what that meant
        let refused = self
            .bots
            .exits
            .get_mut(&read.exit)
            .map(|exit| std::mem::take(&mut exit.refused))
            .unwrap_or_default();
        for (coin, is_buy) in refused {
            let there = held.get(&coin).copied().unwrap_or(Decimal::ZERO);
            self.bot_refusal_settled(bot, read.exit, &coin, is_buy, there);
        }
        if let Some(exit) = self.bots.exits.get_mut(&read.exit) {
            exit.asking = false;
            exit.checked = !left;
            exit.held = Some(held);
            exit.next_ms = now;
        }
        self.bot_exit_step(read.exit, now);
    }

    // ---- what a bot reads of the time before this start ----

    fn past_row(&self, f: &UserFill) -> Value {
        let number = |x: Option<Decimal>| px::wire(x.unwrap_or_default());
        let mut row = json!({
            "coin": f.coin,
            "px": px::wire(f.px),
            "sz": px::wire(f.sz),
            "side": f.side,
            "time": f.time,
            "startPosition": number(f.start_position),
            "dir": f.dir.clone().unwrap_or_default(),
            "closedPnl": number(f.closed_pnl),
            "hash": f.hash.clone().unwrap_or_else(|| bots_desk::NO_HASH.to_string()),
            "oid": f.oid,
            "crossed": f.crossed,
            "fee": px::wire(f.fee),
            "tid": f.tid,
            "feeToken": f.fee_token.clone().unwrap_or_else(|| "USDC".into()),
            "twapId": Value::Null,
        });
        if let Some(builder) = f.builder_fee.filter(|b| *b > Decimal::ZERO) {
            row["builderFee"] = json!(px::wire(builder));
        }
        if let Some(c) = self.bot_cloid_shown(f.cloid.as_deref().and_then(Cloid::from_hex)) {
            row["cloid"] = json!(c);
        }
        row
    }

    pub(super) fn bot_past_rows(&self, bot: u32, start: u64, end: u64) -> Vec<Value> {
        self.bots
            .recall
            .past
            .iter()
            .filter(|f| f.time >= start && f.time <= end && self.bot_past_is(bot, f))
            .map(|f| self.past_row(f))
            .collect()
    }

    fn bot_past_is(&self, bot: u32, f: &UserFill) -> bool {
        let cloid = f.cloid.as_deref().and_then(Cloid::from_hex);
        cloid.and_then(|c| self.bot_owner(&c)) == Some(bot)
    }

    /// How much of an order of the bot filled, by every fill the desk knows: an order fills in parts, and one part was
    /// told as the whole of it.
    pub(super) fn bot_filled_whole(&self, bot: u32, oid: u64) -> f64 {
        let own = |c: Option<Cloid>| c.and_then(|c| self.bot_owner(&c)) == Some(bot);
        let heard: HashMap<u64, f64> = self
            .fill_journal
            .iter()
            .filter(|f| f.oid == oid && own(f.hl.cloid))
            .map(|f| (f.tid, f.sz))
            .collect();
        let past = self.bots.recall.past.iter();
        let earlier: f64 = past
            .filter(|f| f.oid == oid && !heard.contains_key(&f.tid) && self.bot_past_is(bot, f))
            .map(|f| to_f64(f.sz))
            .sum();
        heard.values().sum::<f64>() + earlier
    }

    /// `orderStatus` of an order that filled before this start.
    pub(super) fn bot_past_status(&self, bot: u32, wanted: Option<&Value>) -> Option<Value> {
        let cloid = wanted.and_then(Value::as_str).and_then(Cloid::from_hex);
        let oid = wanted.and_then(Value::as_u64);
        let found = self.bots.recall.past.iter().rev().find(|f| {
            let theirs = f.cloid.as_deref().and_then(Cloid::from_hex);
            let named = |w: Cloid| {
                theirs.is_some_and(|c| {
                    c == w || self.bots.cloids.get(&c).is_some_and(|(_, u)| *u == Some(w))
                })
            };
            self.bot_past_is(bot, f) && (oid == Some(f.oid) || cloid.is_some_and(named))
        })?;
        let sent = found.cloid.as_deref().and_then(Cloid::from_hex);
        let order = json!({ "coin": found.coin, "side": found.side, "limitPx": px::wire(found.px), "sz": "0.0",
            "oid": found.oid, "timestamp": found.time, "origSz": bots_desk::num(self.bot_filled_whole(bot, found.oid)),
            "cloid": self.bot_cloid_shown(sent) });
        Some(
            json!({ "status": "order", "order": { "order": self.bot_order_whole(order, sent, "filled"),
            "status": "filled", "statusTimestamp": found.time } }),
        )
    }

    /// The receipts of a bot's fills of earlier runs, newest first.
    pub(super) fn bot_past_receipts(&self, bot: u32) -> Vec<Value> {
        // those the desk has heard in this run are in its journal
        let heard: HashSet<u64> = self.fill_journal.iter().map(|f| f.tid).collect();
        let read: HashSet<u64> = self.bots.recall.past.iter().map(|f| f.tid).collect();
        let started = self.started_ms;
        let earlier =
            |f: &BotFill| (f.t < started || read.contains(&f.tid)) && !heard.contains(&f.tid);
        self.bots
            .memory
            .fills
            .iter()
            .rev()
            .filter(|f| f.bot == bot && earlier(f) && !f.cloid.is_empty())
            .map(|f| {
                let cloid = Cloid::from_hex(&f.cloid);
                let decided = cloid.and_then(|c| self.bots.decided.get(&c)).copied();
                let (px, notional) = (to_f64(f.px), to_f64(f.px * f.sz));
                let sign = if f.buy { 1.0 } else { -1.0 };
                let foreign = cloid
                    .and_then(|c| self.bots.memory.orders.get(&c))
                    .and_then(|o| o.builder.clone());
                let (kerf, theirs) = match &foreign {
                    Some(_) => (0.0, f.builder_fee),
                    None => (f.builder_fee, 0.0),
                };
                json!({
                    "event": "fill_receipt",
                    "tid": f.tid,
                    "oid": f.oid,
                    "cloid": cloid
                        .and_then(|c| self.bots.cloids.get(&c))
                        .and_then(|(_, own)| own.map(|c| c.to_hex())),
                    "kerfCloid": f.cloid,
                    "exit": cloid.is_some_and(|c| self.bots.exit_cloids.contains(&c)),
                    "coin": f.coin,
                    "side": if f.buy { "B" } else { "A" },
                    "px": px,
                    "sz": to_f64(f.sz),
                    "time": f.t,
                    "liquidity": if f.crossed { "taker" } else { "maker" },
                    "decision_px": decided,
                    "slippage_bps": decided
                        .filter(|mid| *mid > 0.0)
                        .map(|mid| (px - mid) / mid * 1e4 * sign),
                    "fee_usd": f.fee,
                    "fee_hl_usd": f.fee - f.builder_fee,
                    "fee_kerf_usd": kerf,
                    "fee_builder_usd": theirs,
                    "builder": foreign,
                    "fee_bps": (notional > 0.0).then(|| f.fee / notional * 1e4),
                    // the markouts of an earlier run are not kept
                    "earlier_run": true,
                    "final": true,
                })
            })
            .collect()
    }

    /// What the bot's fills made since midnight UTC, over restarts (LIVE).
    pub(super) fn bot_day(&self, bot: u32) -> Value {
        if !self.bots.memory.keeps() {
            return Value::Null;
        }
        let now = now_ms();
        let day = self.bots.memory.since(bot, now - now % 86_400_000);
        json!({ "fills": day.fills, "volume_usd": day.volume_usd, "fee_usd": day.fee_usd,
            "realized_usd": day.realized_usd })
    }
}

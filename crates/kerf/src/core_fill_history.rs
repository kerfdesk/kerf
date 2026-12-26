// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The fills of one market over the last days, for the chart's "My Fills" markers: what the exchange
//! lists for the bound account (`userFillsByTime`, the last 30 days) merged with the fills of this
//! session, so a chart that opens on a market already shows the trades made there yesterday.
//!
//! The read never holds up the trading thread. The exchange has no coin filter, so one read is the
//! account's whole history (paged by time, 2,000 a page, at most [`PAGES_MAX`] pages); it runs in a
//! spawned task, its answer comes back as a message, and it is kept for [`TTL_MS`] per account, which
//! serves every market's chart without asking again. A question that arrives while the first read is
//! under way is answered at once with this session's fills and the word that it is still loading
//! (`pending`); the route asks again for a few seconds before it gives that answer to the page.
//!
//! The merge with the session's fills ([`merge`]) is a pure function: a fill that both lists have
//! appears once (the same trade id, or the same order, time, price and size), marked `session`, in
//! time order, the newest [`SHOWN_MAX`] kept.

use super::*;

/// How far back the exchange is asked.
const WINDOW_MS: u64 = 30 * 24 * 3_600_000;
/// One answer of `userFillsByTime` holds at most this many fills.
const PAGE: usize = 2_000;
/// Pages of one read: 10,000 fills is all the exchange keeps available for an account.
const PAGES_MAX: usize = 5;
/// The most fills one answer of the route holds (the newest).
const SHOWN_MAX: usize = 2_000;
/// A read this young is answered from memory.
pub(super) const TTL_MS: u64 = 60_000;
/// After a failed read the exchange is not asked again for this long (twice that after a 429).
const RETRY_MS: u64 = 15_000;
/// A read that nobody finished (the task died with the connection) is given up after this long.
const READ_GIVE_UP_MS: u64 = 90_000;
/// One page of a read, at most.
const PAGE_TIMEOUT: Duration = Duration::from_secs(10);
/// Accounts whose reads are kept (the ones asked for last).
const KEPT_ACCOUNTS: usize = 3;

/// What the route's first answer says while the account's fills are being read.
pub(super) const LOADING: &str = "loading the account's fills";

/// One fill, from the exchange's list or from this session.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Row {
    /// the exchange's trade id
    pub(super) tid: u64,
    pub(super) t_ms: u64,
    /// the wire coin (`BTC`, `@107`, `xyz:NVDA`)
    pub(super) coin: String,
    pub(super) px: f64,
    pub(super) sz: f64,
    pub(super) buy: bool,
    /// `Open Long`, `Close Short`, `Buy` ...
    pub(super) dir: String,
    /// the fee in dollars, the builder's share included
    pub(super) fee_usd: f64,
    pub(super) closed_pnl: f64,
    /// 0 when not known
    pub(super) oid: u64,
    pub(super) maker: bool,
    /// the fill is one this session made
    pub(super) session: bool,
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::String(text) => text.trim().parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

/// A fill as `userFillsByTime` lists it; `None` for a row that is not a fill.
pub(super) fn parse_row(raw: &Value) -> Option<Row> {
    let coin = raw["coin"].as_str().filter(|c| !c.is_empty())?;
    let (px, sz) = (number(&raw["px"])?, number(&raw["sz"])?);
    if px <= 0.0 || sz <= 0.0 {
        return None;
    }
    let buy = match raw["side"].as_str()? {
        "B" => true,
        "A" => false,
        _ => return None,
    };
    let fee = number(&raw["fee"]).unwrap_or(0.0);
    // a spot buy pays its fee in the token it bought: valued at the fill's price
    let fee_usd = match raw["feeToken"].as_str() {
        Some(token) if !token.eq_ignore_ascii_case("USDC") && !token.is_empty() => fee * px,
        _ => fee,
    };
    let dir = raw["dir"].as_str().filter(|d| !d.is_empty()).map_or_else(
        || (if buy { "Buy" } else { "Sell" }).to_string(),
        str::to_string,
    );
    Some(Row {
        tid: raw["tid"].as_u64()?,
        t_ms: raw["time"].as_u64()?,
        coin: coin.to_string(),
        px,
        sz,
        buy,
        dir,
        fee_usd,
        closed_pnl: number(&raw["closedPnl"]).unwrap_or(0.0),
        oid: raw["oid"].as_u64().unwrap_or(0),
        maker: !raw["crossed"].as_bool().unwrap_or(false),
        session: false,
    })
}

/// What the merge makes of the two lists.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Merged {
    /// oldest first
    pub(super) rows: Vec<Row>,
    /// older fills were left out to keep the newest `limit`
    pub(super) truncated: bool,
}

fn same_size(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-9 * a.abs().max(b.abs()).max(1.0)
}

/// The fills of `coin` that the exchange lists and this session made, once each, oldest first. A
/// fill is the same fill when it has the same trade id, or the same order id (when known), time,
/// price and size: it then keeps the exchange's row (the direction and the closed P&L are only
/// there) and is marked `session`. At most `limit` of the newest are kept.
pub(super) fn merge(coin: &str, exchange: &[Row], session: &[Row], limit: usize) -> Merged {
    let mut list = Listed::default();
    for row in exchange.iter().filter(|r| r.coin == coin) {
        // a page boundary lists the fills of one millisecond twice
        if !list.by_tid.contains_key(&row.tid) {
            list.add(row.clone());
        }
    }
    for mine in session.iter().filter(|r| r.coin == coin) {
        match list.twin_of(mine) {
            Some(i) => list.rows[i].session = true,
            None => {
                let mut row = mine.clone();
                row.session = true;
                list.add(row);
            }
        }
    }
    let mut rows = list.rows;
    rows.sort_by_key(|r| (r.t_ms, r.tid));
    let truncated = rows.len() > limit;
    if truncated {
        rows.drain(..rows.len() - limit);
    }
    Merged { rows, truncated }
}

/// The rows of a merge and how to find one again.
#[derive(Default)]
struct Listed {
    rows: Vec<Row>,
    by_tid: HashMap<u64, usize>,
    /// order and time -> the rows with them: the price and the size are then compared on those few
    by_order: HashMap<(u64, u64), Vec<usize>>,
}

impl Listed {
    fn add(&mut self, row: Row) {
        let at = self.rows.len();
        self.by_tid.insert(row.tid, at);
        if row.oid != 0 {
            self.by_order
                .entry((row.oid, row.t_ms))
                .or_default()
                .push(at);
        }
        self.rows.push(row);
    }

    /// The row that is the same fill as `mine`, if one is listed.
    fn twin_of(&self, mine: &Row) -> Option<usize> {
        if let Some(&i) = self.by_tid.get(&mine.tid) {
            return Some(i);
        }
        if mine.oid == 0 {
            return None;
        }
        self.by_order
            .get(&(mine.oid, mine.t_ms))?
            .iter()
            .copied()
            .find(|&i| same_size(self.rows[i].px, mine.px) && same_size(self.rows[i].sz, mine.sz))
    }
}

/// The page-by-page walk of one read: a full page is followed by the next one, asked from that page's
/// newest fill (the start is inclusive, so the fills of that millisecond come again and the merge
/// drops them by trade id). A short page ends it, complete; a failed page, a full page that cannot
/// move on (all of it in one millisecond) or one page too many leave it incomplete.
#[derive(Debug)]
pub(super) struct Pager {
    next: Option<u64>,
    start: u64,
    rows: Vec<Row>,
    pages: usize,
    complete: bool,
}

impl Pager {
    pub(super) fn new(start_ms: u64) -> Self {
        Pager {
            next: Some(start_ms),
            start: start_ms,
            rows: Vec::new(),
            pages: 0,
            complete: false,
        }
    }

    pub(super) fn next_start(&self) -> Option<u64> {
        self.next
    }

    /// The answer to the page asked for last.
    pub(super) fn take(&mut self, raw: &Value) {
        let Some(start) = self.next.take() else {
            return;
        };
        self.pages += 1;
        let listed = raw.as_array().map_or(0, Vec::len);
        let page: Vec<Row> = raw
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(parse_row)
            .collect();
        let newest = page.iter().map(|r| r.t_ms).max();
        self.rows.extend(page);
        if listed < PAGE {
            self.complete = true;
        } else if let Some(newest) = newest.filter(|t| *t > start && self.pages < PAGES_MAX) {
            self.next = Some(newest);
        }
    }

    /// The page asked for last could not be read.
    pub(super) fn fail(&mut self) {
        self.next = None;
    }

    /// Everything read, oldest first.
    pub(super) fn finish(self, error: Option<String>, limited: bool) -> HistoryRead {
        let mut rows = self.rows;
        rows.sort_by_key(|r| (r.t_ms, r.tid));
        rows.dedup_by_key(|r| r.tid);
        HistoryRead {
            rows,
            complete: self.complete,
            error,
            limited,
            from_ms: self.start,
        }
    }
}

/// What one read of the exchange brought back.
#[derive(Debug, Clone)]
pub struct HistoryRead {
    pub(super) rows: Vec<Row>,
    /// the whole window was read
    pub(super) complete: bool,
    /// the page that failed, when one did
    pub(super) error: Option<String>,
    /// the exchange answered 429
    pub(super) limited: bool,
    /// where the window starts
    pub(super) from_ms: u64,
}

fn read_error(error: hl_core::Error) -> (String, bool) {
    match error {
        hl_core::Error::RateLimited => {
            ("Hyperliquid answered 429 (too many requests)".into(), true)
        }
        other => (other.to_string(), false),
    }
}

async fn read_history(client: &HlClient, account: Address, since: u64) -> HistoryRead {
    let mut pager = Pager::new(since);
    let (mut error, mut limited) = (None, false);
    while let Some(start) = pager.next_start() {
        let body = json!({
            "type": "userFillsByTime",
            "user": account,
            "startTime": start,
            "aggregateByTime": false,
        });
        match tokio::time::timeout(PAGE_TIMEOUT, client.info::<Value>(body)).await {
            Ok(Ok(raw)) => pager.take(&raw),
            Ok(Err(e)) => {
                let (words, was_limited) = read_error(e);
                (error, limited) = (Some(words), was_limited);
                pager.fail();
            }
            Err(_) => {
                error = Some(format!("no answer within {} s", PAGE_TIMEOUT.as_secs()));
                pager.fail();
            }
        }
    }
    pager.finish(error, limited)
}

/// What is kept of one account's reads.
#[derive(Debug)]
struct Kept {
    account: Address,
    /// every market's fills of the last read, oldest first; `None` before the first one arrived
    rows: Option<Vec<Row>>,
    complete: bool,
    from_ms: u64,
    fetched_ms: u64,
    /// the last read failed outright (the rows of an earlier one may be kept next to it)
    error: Option<String>,
    /// the last read stopped early: its rows are kept, the rest of the window is missing
    partial: Option<String>,
    in_flight: bool,
    asked_ms: u64,
    next_try_ms: u64,
    used_ms: u64,
}

impl Kept {
    fn new(account: Address, now: u64) -> Self {
        Kept {
            account,
            rows: None,
            complete: false,
            from_ms: 0,
            fetched_ms: 0,
            error: None,
            partial: None,
            in_flight: false,
            asked_ms: 0,
            next_try_ms: 0,
            used_ms: now,
        }
    }

    fn fresh(&self, now: u64) -> bool {
        self.rows.is_some() && now.saturating_sub(self.fetched_ms) < TTL_MS
    }
}

#[derive(Default)]
pub(super) struct HistoryDesk {
    kept: Vec<Kept>,
}

impl HistoryDesk {
    fn entry(&mut self, account: Address, now: u64) -> &mut Kept {
        let at = match self.kept.iter().position(|k| k.account == account) {
            Some(at) => at,
            None => {
                if self.kept.len() >= KEPT_ACCOUNTS {
                    // the one asked about least recently, unless a read of it is under way
                    let oldest = self
                        .kept
                        .iter()
                        .enumerate()
                        .filter(|(_, k)| !k.in_flight)
                        .min_by_key(|(_, k)| k.used_ms)
                        .map(|(i, _)| i);
                    if let Some(oldest) = oldest {
                        self.kept.remove(oldest);
                    }
                }
                self.kept.push(Kept::new(account, now));
                self.kept.len() - 1
            }
        };
        let kept = &mut self.kept[at];
        kept.used_ms = now;
        kept
    }
}

/// "5 min", "2 h": how old a read is, in words.
fn age_words(ms: u64) -> String {
    match ms / 1000 {
        s if s < 90 => format!("{s} s"),
        s if s < 5_400 => format!("{} min", s / 60),
        s => format!("{} h", s / 3_600),
    }
}

fn row_json(row: &Row) -> Value {
    json!({
        "id": row.tid.to_string(),
        "t_ms": row.t_ms,
        "px": row.px,
        "sz": row.sz,
        "side": if row.buy { "buy" } else { "sell" },
        "dir": row.dir,
        "fee_usd": row.fee_usd,
        "closed_pnl": row.closed_pnl,
        "oid": if row.oid == 0 { Value::Null } else { json!(row.oid) },
        "maker": row.maker,
        "session": row.session,
    })
}

impl Core {
    /// This session's fills of `coin`, from the fill journal.
    fn session_fills(&self, coin: &str) -> Vec<Row> {
        self.fill_journal
            .iter()
            .filter(|f| f.coin == coin)
            .map(|f| Row {
                tid: f.tid,
                t_ms: f.t_ms,
                coin: f.coin.clone(),
                px: f.px,
                sz: f.sz,
                buy: f.is_buy,
                dir: (if f.is_buy { "Buy" } else { "Sell" }).to_string(),
                fee_usd: f.fee.unwrap_or(0.0),
                closed_pnl: 0.0,
                oid: f.oid,
                maker: !f.crossed,
                session: true,
            })
            .collect()
    }

    /// `GET /api/fills/history?coin=`: the fills of the market, answered at once from what is known.
    pub(super) fn fill_history(&mut self, coin: &str) -> Result<Value, String> {
        self.fill_history_at(coin, now_ms())
    }

    pub(super) fn fill_history_at(&mut self, coin: &str, now: u64) -> Result<Value, String> {
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let wire = market.coin.clone();
        let session = self.session_fills(&wire);
        let paper_rows = self.exec_mode == ExecMode::Paper && !session.is_empty();
        let account = self.user.filter(|_| !self.offline);
        let Some(account) = account else {
            let why = if self.user.is_none() {
                "no account is bound to this desk: only this session's fills are shown"
            } else {
                "the desk has no connection to Hyperliquid: only this session's fills are shown"
            };
            return Ok(self.history_answer(
                &wire,
                None,
                &session,
                Some(why.to_string()),
                false,
                now,
            ));
        };
        // a read that nobody finished does not block the next one for ever
        let spawn = {
            let kept = self.fills_desk.entry(account, now);
            if kept.in_flight && now.saturating_sub(kept.asked_ms) > READ_GIVE_UP_MS {
                kept.in_flight = false;
            }
            let wanted = !kept.fresh(now) && !kept.in_flight && now >= kept.next_try_ms;
            if wanted {
                kept.in_flight = true;
                kept.asked_ms = now;
            }
            wanted
        };
        if spawn {
            let (client, tx) = (self.client.clone(), self.tx.clone());
            let since = now.saturating_sub(WINDOW_MS);
            tokio::spawn(async move {
                let read = read_history(&client, account, since).await;
                let _ = tx.send(CoreMsg::FillHistory { account, read });
            });
        }
        let kept = self.fills_desk.entry(account, now);
        let pending = kept.rows.is_none() && kept.in_flight;
        let rows = kept.rows.clone();
        let (complete, from_ms, fetched_ms) = (kept.complete, kept.from_ms, kept.fetched_ms);
        let (error, partial) = (kept.error.clone(), kept.partial.clone());
        let mut answer = self.history_answer(
            &wire,
            rows.as_deref().map(|r| (r, complete, from_ms)),
            &session,
            None,
            pending,
            now,
        );
        // what the person should know about this answer, one thing at a time
        let note = if pending {
            Some(LOADING.to_string())
        } else if rows.is_none() {
            Some(format!(
                "the account's fills could not be read from Hyperliquid ({}): only this session's fills are shown",
                error.as_deref().unwrap_or("no answer")
            ))
        } else if let Some(error) = error.as_deref() {
            Some(format!(
                "the last refresh failed ({error}): showing the fills read {} ago",
                age_words(now.saturating_sub(fetched_ms))
            ))
        } else if let Some(partial) = partial.as_deref() {
            Some(format!(
                "the read of the account's fills stopped early ({partial}): newer fills may be missing"
            ))
        } else if answer["truncated"] == true && !complete {
            Some("Hyperliquid keeps at most 10,000 fills per account: the newest of the last 30 days may be missing here".to_string())
        } else if answer["truncated"] == true {
            Some(format!(
                "the newest {SHOWN_MAX} fills of this market are shown"
            ))
        } else if paper_rows {
            Some(
                "PAPER: this session's simulated fills are listed with the account's real ones"
                    .to_string(),
            )
        } else {
            None
        };
        answer["note"] = note.map_or(Value::Null, Value::from);
        Ok(answer)
    }

    /// The answer's body: `exchange` is what a read of the account holds (`None`: nothing).
    fn history_answer(
        &self,
        coin: &str,
        exchange: Option<(&[Row], bool, u64)>,
        session: &[Row],
        note: Option<String>,
        pending: bool,
        now: u64,
    ) -> Value {
        let (read, complete, from_ms) = match exchange {
            Some((rows, complete, from)) => (rows, complete, from),
            None => (&[][..], true, self.started_ms),
        };
        let merged = merge(coin, read, session, SHOWN_MAX);
        let from = if merged.truncated || !complete {
            merged.rows.first().map_or(from_ms, |r| r.t_ms.min(now))
        } else {
            from_ms
        };
        json!({
            "coin": coin,
            "source": if exchange.is_some() { "exchange" } else { "session" },
            "account": self.user.map(|a| a.to_hex()),
            "from_ms": from,
            "fills": merged.rows.iter().map(row_json).collect::<Vec<_>>(),
            "truncated": merged.truncated || (exchange.is_some() && !complete),
            "note": note,
            "pending": pending,
        })
    }

    /// A read of the exchange came back.
    pub(super) fn on_fill_history(&mut self, account: Address, read: HistoryRead) {
        let now = now_ms();
        let kept = self.fills_desk.entry(account, now);
        kept.in_flight = false;
        let wait = if read.limited { RETRY_MS * 4 } else { RETRY_MS };
        match (&read.error, read.rows.is_empty()) {
            // the first page failed: nothing new; an earlier read's rows stay as they were
            (Some(error), true) => {
                kept.next_try_ms = now + wait;
                kept.error = Some(error.clone());
            }
            _ => {
                kept.error = None;
                kept.partial = read.error.clone();
                if read.error.is_some() {
                    kept.next_try_ms = now + wait;
                }
                kept.complete = read.complete;
                kept.from_ms = read.from_ms;
                kept.fetched_ms = now;
                kept.rows = Some(read.rows);
            }
        }
    }
}

#[cfg(test)]
impl HistoryDesk {
    /// (tests) a read of the account is under way, as if one had been started at `now`.
    pub(super) fn mark_in_flight(&mut self, account: Address, now: u64) {
        let kept = self.entry(account, now);
        kept.in_flight = true;
        kept.asked_ms = now;
    }

    pub(super) fn in_flight(&mut self, account: Address) -> bool {
        self.entry(account, now_ms()).in_flight
    }
}

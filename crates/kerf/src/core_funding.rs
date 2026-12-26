// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Funding on the desk: every payment of the account read, booked once and split between the
//! pairs that held the position.
//!
//! Live, a payment arrives on the `userFundings` stream within a second or two of the hour. The
//! stream alone proves nothing complete (its snapshot after a reconnect holds 100 rows), so
//! `userFunding` is read as well: at the start from where the last session's reads ended, after
//! every reconnect, a little after every hour, and when `cumFunding` of a position says a payment
//! is missing. Every copy of a payment goes through one ledger ([`FundingLedger`]), which books
//! the first and drops the rest. Each page of a read passes the rate guard as optional traffic:
//! it waits while the request budget is low or the exchange pushes back.
//!
//! Paper, the paper exchange settles funding at each hour boundary and its payments take the
//! same path.
//!
//! A booked payment is a line in the journal, a row of the session export, an entry in the
//! execution log, and an amount on the card of every pair that owns part of it. How far the reads
//! are complete is kept in the standing store (section `funding`), so a restart reads what the
//! desk missed while it was down and nothing else. Engines do not survive a restart: what is
//! booked after one is the account's, also when a pair of the earlier session still holds its
//! legs on the exchange.

use super::*;
use crate::journal::{FundingShareLine, JournalFunding, TaskKind};
use hl_core::funding::{parse_fundings, CumFunding, FundingPages, FundingPayment};
use hl_engines::funding::{BookedFunding, CrossCheck, FundingLedger, Offer};

const HOUR_MS: u64 = 3_600_000;
/// The desk's section of the standing store.
const STANDING_SECTION: &str = "funding";
/// Every read starts this long before the point the reads are complete to, and payments settled
/// since then are told apart by time and coin: a payment that appears in `userFunding` a little
/// after its hour, or a clock a few minutes off the exchange's, loses nothing.
const OVERLAP_MS: u64 = 10 * 60_000;
/// A desk that was away longer than this reads only this far back (the journal's longest range
/// but one).
const LOOKBACK_MS: u64 = 30 * 24 * HOUR_MS;
/// One read this long after every hour: the push of an hour can be lost with the socket.
const HOURLY_READ_DELAY_MS: u64 = 75_000;
/// Pages of one read (500 rows each); what is left waits for the next read.
const PAGES_PER_READ: usize = 40;
const PAGE_SPACING_MS: u64 = 300;
/// A read that failed is tried again after this long, doubling up to the maximum.
const RETRY_MIN_MS: u64 = 5_000;
const RETRY_MAX_MS: u64 = 300_000;
/// Reads that failed in a row before the user is told the journal is behind.
const FAILURES_BEFORE_ALERT: u32 = 4;
/// Payments kept for Export Session CSV; bounded so a 24/7 desk stays flat.
const MAX_SESSION_ROWS: usize = 5_000;
/// Payments booked at once that still get a line each in the execution log; more get one line.
const LOG_ROWS_AT_ONCE: usize = 8;
/// Pairs whose kind is remembered for the journal after they left the desk.
const MAX_PAIR_KINDS: usize = 4_096;

/// What the standing store keeps: every payment settled up to here is in the journal.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Standing {
    through_ms: u64,
}

/// `cumFunding` of the positions one account snapshot read, with what tells how current it is.
pub struct CumFundingRead {
    pub(super) requested_ms: u64,
    /// dexes whose `clearinghouseState` was read: positions elsewhere are unknown, not closed
    pub(super) read_dexs: Vec<String>,
    /// per dex read, the exchange's own time of the state
    pub(super) state_ms: HashMap<String, u64>,
    pub(super) positions: Vec<(String, CumFunding)>,
}

/// One read of `userFunding` under way.
struct Reading {
    pages: FundingPages,
    /// a page was asked for and has not come back
    inflight: bool,
    /// the next page is asked for no earlier than this
    next_page_ms: u64,
    /// the cross-check waits for this read
    for_cross_check: bool,
}

pub(super) struct FundingDesk {
    ledger: FundingLedger,
    /// the journal and the standing store were read (done on first use: a test core is given
    /// its journal after it is built)
    started: bool,
    /// Every payment settled up to here is journaled.
    through_ms: u64,
    /// what the pages read so far cover: `through_ms` follows it as waiting payments are booked
    read_through_ms: u64,
    reading: Option<Reading>,
    /// a read is wanted from this time on
    wanted_from: Option<u64>,
    /// the cross-check asked for the read that is wanted
    wanted_by_cross_check: bool,
    retry_at_ms: u64,
    retry_ms: u64,
    failures: u32,
    /// when the read after the next hour is due
    hourly_at_ms: u64,
    /// `Core::connected_ms` of the connection whose recovery read was asked for
    recovered_connection_ms: u64,
    truncation_noted: bool,
    /// the session's payments, for Export Session CSV
    pub(super) session: VecDeque<JournalFunding>,
    /// payments that came before the exchange's clock was read: they are offered when it is
    early: Vec<FundingPayment>,
    /// what each pair is (spread or carry), for the journal line of a payment booked after the
    /// pair left the desk
    pair_kinds: BTreeMap<u32, TaskKind>,
}

impl FundingDesk {
    pub(super) fn new(started_ms: u64) -> Self {
        FundingDesk {
            ledger: FundingLedger::new(started_ms),
            started: false,
            through_ms: started_ms,
            read_through_ms: started_ms,
            reading: None,
            wanted_from: None,
            wanted_by_cross_check: false,
            retry_at_ms: 0,
            retry_ms: RETRY_MIN_MS,
            failures: 0,
            hourly_at_ms: 0,
            recovered_connection_ms: 0,
            truncation_noted: false,
            session: VecDeque::new(),
            early: Vec::new(),
            pair_kinds: BTreeMap::new(),
        }
    }

    /// Payments accepted and not booked yet (they wait for the fill stream to pass them).
    #[cfg(test)]
    pub(super) fn pending(&self) -> usize {
        self.ledger.pending()
    }

    #[cfg(test)]
    pub(super) fn through_ms(&self) -> u64 {
        self.through_ms
    }

    /// Where the read that is wanted starts, if one is.
    #[cfg(test)]
    pub(super) fn wanted_from(&self) -> Option<u64> {
        self.wanted_from
    }

    #[cfg(test)]
    pub(super) fn is_reading(&self) -> bool {
        self.reading.is_some()
    }
}

/// The time of the read due after the next hour boundary.
fn next_hourly_read(now: u64) -> u64 {
    (now / HOUR_MS + 1) * HOUR_MS + HOURLY_READ_DELAY_MS
}

/// Signed dollars for a log line: a payment of a tenth of a cent must not read `$0.00`.
fn signed_usd(usd: f64) -> String {
    let sign = if usd < 0.0 { '-' } else { '+' };
    format!("{sign}${:.4}", usd.abs())
}

impl Core {
    /// Whether the account's real payments are booked (paper books the paper exchange's).
    fn funding_live(&self) -> bool {
        self.exec_mode == ExecMode::Live
    }

    /// Reads where the last session left off: the point its reads were complete to (the standing
    /// store, else the newest payment in the journal, else this session's start), and the
    /// payments already journaled from the overlap before it on.
    ///
    /// A payment carries the exchange's time. LIVE, "now" and this session's start are therefore moved to the
    /// exchange's clock: with this machine's clock five minutes ahead, the payment of the session's first minutes was
    /// earlier than the session's start and was never booked; with the clock behind, the payment before the session
    /// was this session's. (PAPER's payments are made by this machine, at its own clock.)
    fn funding_start(&mut self) {
        self.funding.started = true;
        let live = self.funding_live();
        let now = if live {
            self.exchange_clock(now_ms())
        } else {
            now_ms()
        };
        let earliest = now.saturating_sub(LOOKBACK_MS);
        let journaled = match (&self.journal, self.funding_live()) {
            (Some(journal), true) => crate::journal::funding_keys(
                journal.path(),
                journal.limit_bytes(),
                earliest.saturating_sub(OVERLAP_MS),
            ),
            _ => Vec::new(),
        };
        let stored = self
            .standing
            .get::<Standing>(STANDING_SECTION)
            .map(|standing| standing.through_ms)
            .filter(|through| *through > 0 && self.funding_live());
        let cursor = stored.or_else(|| journaled.iter().map(|(time, _)| *time).max());
        let (through, floor) = match cursor {
            Some(cursor) => {
                let through = cursor.clamp(earliest, now.max(earliest));
                (through, through.saturating_sub(OVERLAP_MS))
            }
            // nothing was ever booked for this account: its history before this desk is not ours
            None => {
                let start = if live {
                    self.session_start_there()
                } else {
                    self.started_ms
                };
                (start, start)
            }
        };
        self.funding.through_ms = through;
        self.funding.read_through_ms = through;
        // (the fills of a pair opened while the start waited for the clock are in it already)
        self.funding.ledger.begin_at(floor);
        for (time, coin) in &journaled {
            self.funding.ledger.remember(*time, coin);
        }
        self.funding.hourly_at_ms = next_hourly_read(now);
        if self.funding_live() {
            self.funding.wanted_from = Some(floor);
        }
    }

    /// Once a second.
    pub(super) fn funding_second(&mut self, now: u64) {
        if !self.funding.started {
            // LIVE the start is told by the exchange's clock: it waits for the reading of it
            if self.funding_live() && self.clock_awaited(now) {
                return;
            }
            self.funding_start();
            let early = std::mem::take(&mut self.funding.early);
            if !early.is_empty() {
                self.funding_ingest(early);
            }
        }
        if self.funding_live() {
            self.funding_schedule_reads(now);
            self.funding_drive_read(now);
        } else {
            let payments = {
                let (ctxs, universe) = (&self.ctxs, &self.universe);
                self.paper.settle_funding(now, |coin| {
                    ctxs.get(coin)
                        .copied()
                        .or_else(|| universe.get(coin).and_then(|m| m.ctx))
                        .map(|ctx| (ctx.funding, ctx.oracle_px))
                })
            };
            self.funding_ingest(payments);
        }
        // A pair that left the desk (dismissed, pruned) no longer owns the position it held.
        for id in self.funding.ledger.followed_pairs() {
            if !self.pairs.contains_key(&id) {
                self.funding.ledger.release_pair(id, now);
            }
        }
        self.funding_settle(now);
        // nothing is read in paper: what the clock has passed is settled and booked
        if !self.funding_live()
            && now.saturating_sub(self.funding.ledger.floor_ms()) > 2 * OVERLAP_MS
        {
            self.funding
                .ledger
                .raise_floor(now.saturating_sub(OVERLAP_MS));
        }
    }

    /// Payments from any source (the stream, a page of `userFunding`, the paper exchange).
    /// Returns how many were new.
    pub(super) fn funding_ingest(&mut self, payments: Vec<FundingPayment>) -> usize {
        if !self.funding.started {
            if self.funding_live() && self.clock_awaited(now_ms()) {
                self.funding.early.extend(payments);
                return 0;
            }
            self.funding_start();
        }
        let mut fresh = 0;
        for payment in payments {
            if self.funding.ledger.offer(payment.clone()) == Offer::Accepted {
                self.bot_funding(&payment);
                fresh += 1;
            }
        }
        fresh
    }

    /// A message of the `userFundings` stream.
    pub(super) fn funding_on_stream(&mut self, payments: Vec<FundingPayment>) {
        // a paper desk next to a funded account books the paper exchange's payments, not these
        if !self.funding_live() {
            return;
        }
        if self.funding_ingest(payments) > 0 {
            self.funding_settle(now_ms());
        }
    }

    /// A fill of the account: the ledger follows the perp legs of the pairs, and a position that
    /// changed may have been opened anew.
    pub(super) fn funding_on_fill(&mut self, fill: &Fill) {
        if self.universe.get(&fill.coin).is_some_and(|m| m.is_spot()) {
            return;
        }
        self.funding.ledger.position_changed(&fill.coin);
        let Some(cloid) = fill.cloid.as_ref() else {
            return;
        };
        if cloid_session(cloid) != Some(hl_engines::current_cloid_session()) {
            return;
        }
        let Some((id, _, _)) = parse_cloid(cloid) else {
            return;
        };
        let Some(pair) = self.pairs.get(&id) else {
            return;
        };
        if !pair.coins().contains(&fill.coin.as_str()) {
            return;
        }
        let kind = match pair.config().kind {
            PairKind::Spread => TaskKind::Pair,
            PairKind::Carry => TaskKind::Carry,
        };
        self.funding.pair_kinds.insert(id, kind);
        while self.funding.pair_kinds.len() > MAX_PAIR_KINDS {
            self.funding.pair_kinds.pop_first();
        }
        let change = if fill.is_buy { fill.sz } else { -fill.sz };
        let time = if fill.time_ms > 0 {
            fill.time_ms
        } else {
            now_ms()
        };
        self.funding
            .ledger
            .on_pair_fill(id, &fill.coin, change, time);
    }

    /// Books every waiting payment the fill stream has passed.
    fn funding_settle(&mut self, now: u64) {
        let watermark = match self.exec_mode {
            ExecMode::Paper => now,
            ExecMode::Live => self.fills_watermark_ms,
        };
        let booked = self.funding.ledger.settle(watermark);
        if booked.is_empty() {
            return;
        }
        self.funding_book(booked);
        self.funding_mark_through(self.funding.read_through_ms);
    }

    /// The core is stopping: what still waits is booked with the fills on hand, rather than left
    /// for the next start, which would know no pair.
    pub(super) fn funding_flush(&mut self) {
        let booked = self.funding.ledger.settle(u64::MAX);
        self.funding_book(booked);
    }

    fn funding_book(&mut self, booked: Vec<BookedFunding>) {
        if booked.is_empty() {
            return;
        }
        let each = booked.len() <= LOG_ROWS_AT_ONCE;
        let (count, mut total) = (booked.len(), 0.0);
        for payment in booked {
            total += to_f64(payment.payment.usdc);
            self.funding_book_one(payment, each);
        }
        if !each {
            self.log_exec(
                "funding",
                "funding",
                "",
                format!("{count} funding payments booked: net {}", signed_usd(total)),
                "booked".into(),
                true,
                Timing::default(),
            );
        }
        self.state_dirty = true;
    }

    fn funding_book_one(&mut self, booked: BookedFunding, log: bool) {
        let payment = &booked.payment;
        let usdc = to_f64(payment.usdc);
        let shares: Vec<FundingShareLine> = booked
            .shares
            .iter()
            .map(|share| FundingShareLine {
                // the label this pair's fills carry in the journal
                owner: format!("engine#{}", share.pair),
                kind: self
                    .funding
                    .pair_kinds
                    .get(&share.pair)
                    .copied()
                    .unwrap_or(TaskKind::Pair),
                szi: to_f64(share.szi),
                usdc: to_f64(share.usdc),
                share: if usdc != 0.0 {
                    to_f64(share.usdc) / usdc
                } else {
                    0.0
                },
            })
            .collect();
        for share in &booked.shares {
            if let Some(pair) = self.pairs.get_mut(&share.pair) {
                pair.book_funding(&payment.coin, to_f64(share.usdc), payment.time);
            }
        }
        let line = JournalFunding {
            t_ms: payment.time,
            coin: payment.coin.clone(),
            name: self.display_name(&payment.coin),
            usdc,
            szi: to_f64(payment.szi),
            rate: to_f64(payment.funding_rate),
            shares,
        };
        if log {
            let owners = if line.shares.is_empty() {
                String::new()
            } else {
                let parts: Vec<String> = line
                    .shares
                    .iter()
                    .map(|s| format!("{} {}", s.owner, signed_usd(s.usdc)))
                    .collect();
                format!(" - {}", parts.join(", "))
            };
            let detail = format!(
                "funding {} on {} at {:+.4}%/h{owners}",
                signed_usd(usdc),
                px::wire(payment.szi),
                line.rate * 100.0
            );
            self.log_exec(
                "funding",
                "funding",
                &payment.coin,
                detail,
                "booked".into(),
                true,
                Timing::default(),
            );
        }
        if let Some(journal) = self.journal.as_mut() {
            journal.append_funding(line.clone());
        }
        if self.funding.session.len() >= MAX_SESSION_ROWS {
            self.funding.session.pop_front();
        }
        self.funding.session.push_back(line);
    }

    /// The reads are complete to `read_through_ms`: the mark the next start reads from moves up
    /// to it, but never past a payment that is not in the journal yet.
    fn funding_mark_through(&mut self, read_through_ms: u64) {
        let safe = match self.funding.ledger.oldest_pending_ms() {
            Some(oldest) => read_through_ms.min(oldest.saturating_sub(1)),
            None => read_through_ms,
        };
        if safe <= self.funding.through_ms {
            return;
        }
        self.funding.through_ms = safe;
        self.funding
            .ledger
            .raise_floor(safe.saturating_sub(OVERLAP_MS));
        let standing = Standing { through_ms: safe };
        if let Err(error) = self.standing.set(STANDING_SECTION, &standing) {
            tracing::warn!("funding: the point the reads are complete to was not saved: {error}");
        }
    }

    /// Asks for a read of `userFunding` from `from_ms` on (or earlier, if one is wanted already).
    fn funding_want_read(&mut self, from_ms: u64) {
        let from = from_ms.max(self.funding.ledger.floor_ms());
        self.funding.wanted_from = Some(self.funding.wanted_from.map_or(from, |w| w.min(from)));
    }

    /// Where a routine read starts: the overlap before the point the reads are complete to.
    fn funding_read_start(&self) -> u64 {
        self.funding.through_ms.saturating_sub(OVERLAP_MS)
    }

    fn funding_schedule_reads(&mut self, now: u64) {
        if self.offline || self.user.is_none() {
            return;
        }
        // Back after a gap: the pushes of the hours it covered are gone. The first connection needs no
        // recovery (the read at the start covers it); a socket that dropped and came back before this
        // tick ever saw the first one is a recovery all the same: this runs once a second, a reconnect
        // may come within it.
        if self.ws_connected && self.funding.recovered_connection_ms != self.connected_ms {
            let first = self.funding.recovered_connection_ms == 0 && self.ws_reconnects == 0;
            self.funding.recovered_connection_ms = self.connected_ms;
            if !first {
                self.funding_want_read(self.funding_read_start());
            }
        }
        if now >= self.funding.hourly_at_ms {
            self.funding.hourly_at_ms = next_hourly_read(now);
            self.funding_want_read(self.funding_read_start());
        }
    }

    /// Starts the read that is wanted, asks for the next page of the one under way, or ends it.
    fn funding_drive_read(&mut self, now: u64) {
        let Some(user) = self.user.filter(|_| !self.offline) else {
            return;
        };
        let Some(request) = self.funding_next_request(&user.to_hex(), now) else {
            return;
        };
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let page = client
                .info::<Value>(request)
                .await
                .map_err(|error| error.to_string())
                .and_then(|raw| {
                    // an error object is not an empty page
                    raw.is_array()
                        .then(|| parse_fundings(&raw))
                        .ok_or_else(|| format!("unexpected answer: {raw}"))
                });
            let _ = tx.send(CoreMsg::FundingPage(page));
        });
    }

    /// The body of the `userFunding` request to send now, if any: the first page of the read
    /// that is wanted, or the next page of the one under way. `None` while a page is out, between
    /// pages, after a failure until its retry is due, and while the rate guard holds it back.
    pub(super) fn funding_next_request(&mut self, user: &str, now: u64) -> Option<Value> {
        if self.funding.reading.is_none() {
            let from = self
                .funding
                .wanted_from
                .filter(|_| now >= self.funding.retry_at_ms)?;
            self.funding.wanted_from = None;
            self.funding.reading = Some(Reading {
                pages: FundingPages::new(from, now, PAGES_PER_READ),
                inflight: false,
                next_page_ms: now,
                for_cross_check: std::mem::take(&mut self.funding.wanted_by_cross_check),
            });
        }
        let reading = self.funding.reading.as_ref()?;
        if reading.inflight {
            return None;
        }
        if reading.pages.is_done() {
            self.funding_end_read(now);
            return None;
        }
        if now < reading.next_page_ms {
            return None;
        }
        // Optional traffic: it waits while the request budget is low or the exchange pushes
        // back, and takes its turn in the burst bucket behind exits and hedges.
        let wait = if !self.limiter.has_headroom(now) {
            Some(RETRY_MIN_MS)
        } else {
            match self.limiter.check(ActionClass::Optional, now) {
                Verdict::Send => None,
                Verdict::Deny { retry_in_ms, .. } => Some(retry_in_ms.clamp(1_000, RETRY_MAX_MS)),
            }
        };
        let reading = self.funding.reading.as_mut()?;
        if let Some(wait) = wait {
            reading.next_page_ms = now + wait;
            return None;
        }
        let request = reading.pages.request(user)?;
        reading.inflight = true;
        Some(request)
    }

    /// A page of `userFunding` came back (or the request failed).
    pub(super) fn on_funding_page(&mut self, page: Result<Vec<FundingPayment>, String>) {
        let now = now_ms();
        let Some(reading) = self.funding.reading.as_mut() else {
            return;
        };
        reading.inflight = false;
        reading.next_page_ms = now + PAGE_SPACING_MS;
        match page {
            Ok(rows) => {
                let fresh = reading.pages.take(rows);
                let through = reading.pages.through_ms();
                self.funding_ingest(fresh);
                self.funding_settle(now);
                if let Some(through) = through {
                    self.funding.read_through_ms = self.funding.read_through_ms.max(through);
                    self.funding_mark_through(through);
                }
            }
            Err(error) => {
                reading.pages.fail();
                tracing::warn!("funding: userFunding could not be read: {error}");
            }
        }
        if self
            .funding
            .reading
            .as_ref()
            .is_some_and(|r| r.pages.is_done())
        {
            self.funding_end_read(now);
        }
    }

    fn funding_end_read(&mut self, now: u64) {
        let Some(reading) = self.funding.reading.take() else {
            return;
        };
        let complete = reading.pages.is_complete();
        if reading.pages.is_truncated() && !self.funding.truncation_noted {
            self.funding.truncation_noted = true;
            self.alert(
                AlertLevel::Info,
                "",
                "More than 500 funding payments share one timestamp: Hyperliquid returns only the first 500 of them, so the journal misses the rest. Compare it with the exchange's funding history.".into(),
            );
        }
        if reading.for_cross_check {
            self.funding.ledger.reread_done(complete);
        }
        if complete {
            self.funding.retry_ms = RETRY_MIN_MS;
            self.funding.failures = 0;
            return;
        }
        // What the pages brought is booked; the rest is read from there on.
        self.funding_want_read(self.funding_read_start());
        if reading.pages.pages() >= PAGES_PER_READ {
            return; // a long history: the next read goes on at once
        }
        self.funding.retry_at_ms = now + self.funding.retry_ms;
        self.funding.retry_ms = (self.funding.retry_ms * 2).min(RETRY_MAX_MS);
        self.funding.failures += 1;
        if self.funding.failures == FAILURES_BEFORE_ALERT {
            self.alert(
                AlertLevel::Info,
                "",
                "Funding payments could not be read from Hyperliquid several times in a row. The journal and the pair cards are behind until a read succeeds; it is retried by itself.".into(),
            );
        }
    }

    /// `cumFunding` of the positions of an account snapshot against what was booked for them.
    pub(super) fn funding_cross_check(&mut self, update: &CumFundingRead) {
        self.funding_cross_check_at(update, now_ms());
    }

    fn funding_cross_check_at(&mut self, update: &CumFundingRead, now: u64) {
        if !self.funding_live() || !self.funding.started {
            return;
        }
        let read = |coin: &str| {
            update
                .read_dexs
                .iter()
                .any(|dex| dex == hip3::split_coin(coin).0)
        };
        // a position that is gone has no total to compare with
        let open: HashSet<&str> = update
            .positions
            .iter()
            .map(|(coin, _)| coin.as_str())
            .collect();
        self.funding
            .ledger
            .retain_tracks(|coin| !read(coin) || open.contains(coin));
        for (coin, cum) in &update.positions {
            let state_ms = update
                .state_ms
                .get(hip3::split_coin(coin).0)
                .copied()
                .unwrap_or(update.requested_ms);
            let received = cum.received_since_open();
            match self
                .funding
                .ledger
                .cross_check(coin, received, state_ms, now)
            {
                CrossCheck::Agrees | CrossCheck::Waiting => {}
                CrossCheck::Reread { from_ms } => {
                    self.funding.wanted_by_cross_check = true;
                    self.funding_want_read(from_ms.saturating_sub(OVERLAP_MS));
                    self.funding.retry_at_ms = self.funding.retry_at_ms.min(now);
                }
                CrossCheck::Differs {
                    booked,
                    exchange,
                    position_changed,
                } => {
                    let detail = format!(
                        "booked {} since the last check, Hyperliquid's cumFunding moved by {}",
                        signed_usd(to_f64(booked)),
                        signed_usd(to_f64(exchange))
                    );
                    if position_changed {
                        // closed and opened again: the exchange counts from the new opening
                        self.log_exec(
                            "funding",
                            "funding",
                            coin,
                            format!("{detail} - the position changed meanwhile, the comparison starts over"),
                            "restarted".into(),
                            true,
                            Timing::default(),
                        );
                    } else {
                        self.log_exec(
                            "funding",
                            "funding",
                            coin,
                            detail.clone(),
                            "differs".into(),
                            false,
                            Timing::default(),
                        );
                        self.alert(
                            AlertLevel::Info,
                            coin,
                            format!("Funding of {coin}: {detail}, also after the payments were read again. The journal may miss a payment: compare it with the exchange's funding history."),
                        );
                    }
                }
            }
        }
    }
}

/// `cumFunding` of one position of a `clearinghouseState` answer, for the cross-check.
pub(super) fn cum_funding_of(position: &Value) -> Option<(String, CumFunding)> {
    let coin = position["coin"].as_str()?;
    Some((coin.to_string(), CumFunding::from_position(position)?))
}

#[cfg(test)]
#[path = "core_funding_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mock_funding_tests.rs"]
mod mock_tests;

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The fills the exchange made while KERF was closed: a stop that fired overnight, an order that filled after a crash,
//! a trade made on another client. The exchange lists the account's newest fills when the desk connects; the ones
//! later than the last fill the journal holds, and not in it, are written into it at the start, so Results, the
//! costs, the figures of the day and the CSV hold what the account traded. That list is short (the newest 30 on
//! 25.12): when it does not go back to the journal's last fill, the time between is read by `userFillsByTime`.
//!
//! They are written down and told to what copying holds (`core_copy_held.rs`), nothing else: no engine hears of them, no
//! order follows from them, and they are not of this session. Only a stop entry whose trigger fired on the exchange
//! meanwhile hears of its own fills, as it does of those in the list: its stop is placed for them.
//!
//! What only a running desk could measure (the mid at the send, the markouts, the tool of a task) is left out, not made
//! up. A journal that holds no fill yet stays as it is: what the account did before KERF is not its record.

use super::*;
use std::path::{Path, PathBuf};

/// A fill this much older than the journal's last one is still looked for in it: fills of one moment may have come in
/// another order.
const OVERLAP_MS: u64 = 60_000;
/// The rows wait this long for the list of markets (it has the names of the spot pairs and the tokens fees are paid
/// in); then they are written with what is known.
const MARKETS_WAIT_MS: u64 = 60_000;
/// The pauses before the tries to read the time between, s. After the last one the rows of the list are written alone,
/// and the log says so.
const READ_TRIES_S: [u64; 4] = [0, 15, 45, 120];

/// The rows found at the start, until they are written.
#[derive(Default)]
pub(super) struct Missed {
    rows: Vec<UserFill>,
    since_ms: u64,
    /// the trade ids the journal holds around its last fill
    known: HashSet<u64>,
    /// the fills since the journal's last one are being read, and the rows wait for them
    reading: bool,
    /// that read is in: with its rows written the journal has no hole
    whole: bool,
    /// newer fills are in the journal already, so the rows go behind them
    mixed: bool,
    /// the journal holds a fill, so it gets the rows (one without stays as it is; the copying asks all the same)
    journal: bool,
}

impl Missed {
    /// Whether the fills made while KERF was closed are still being read.
    pub(super) fn reading(&self) -> bool {
        self.reading
    }
}

/// The note beside the journal while the time between is not read: the time of its last fill before the hole. A journal
/// that ends with the newest fill says nothing of a hole before it, so a start after KERF was closed meanwhile, or
/// after a read that failed, looks from here. Once a hole is filled after newer fills were written, the note says
/// [`MIXED`]: the file's rows are not in the order of time any more, and its last fill is looked for in all of it.
const MIXED: &str = "mixed";

fn note_of(journal: &Path) -> PathBuf {
    journal.with_extension("unread")
}

impl Core {
    /// The fills from before this session, as the first snapshot of the start lists them: the ones the journal lacks
    /// are kept to be written.
    pub(super) fn fills_from_before(&mut self, listed: Vec<UserFill>, now: u64) {
        let session = self.session_start_there();
        if listed.is_empty() {
            return;
        }
        let Some(journal) = self.journal.as_ref() else {
            return self.read_without_a_journal(&listed);
        };
        let (path, limit) = (journal.path().to_path_buf(), journal.limit_bytes());
        let known = |overlap| crate::journal::last_fills(&path, limit, session, overlap);
        let noted = std::fs::read_to_string(note_of(&path)).ok();
        let overlap = if noted.is_some() {
            u64::MAX
        } else {
            OVERLAP_MS
        };
        let Some((newest, ids)) = known(overlap) else {
            return self.read_without_a_journal(&listed);
        };
        let hole = noted
            .as_ref()
            .and_then(|note| note.trim().parse::<u64>().ok());
        let last = hole.map_or(newest, |from| from.min(newest));
        // a list that goes back to the journal's last fill has everything since
        let whole = listed.iter().any(|fill| fill.time <= last);
        let mut rows: Vec<UserFill> = listed
            .into_iter()
            .filter(|fill| fill.time.saturating_add(OVERLAP_MS) >= last && !ids.contains(&fill.tid))
            .collect();
        rows.sort_by_key(|fill| (fill.time, fill.tid));
        self.missed_fills = Missed {
            rows,
            since_ms: now,
            known: ids,
            reading: false,
            whole,
            mixed: noted.is_some(),
            journal: true,
        };
        if whole && self.missed_fills.rows.is_empty() && hole.is_some() {
            self.forget_the_hole();
        }
        if !whole {
            if let Err(error) = std::fs::write(note_of(&path), last.to_string()) {
                tracing::warn!(
                    "the note of the fills still to be read could not be written: {error}"
                );
            }
            self.read_missed_fills(last.saturating_sub(OVERLAP_MS));
        }
        self.write_missed_fills(now);
    }

    /// A journal without a fill gets none of these, but what copying holds counts them, and a stop entry that rests on the
    /// exchange may have fired: a list that does not go back to the last moment the copying's file knows of, or to when
    /// the entry was made, is read up to there.
    fn read_without_a_journal(&mut self, listed: &[UserFill]) {
        let entries = self.entries.map.values().filter(|e| e.is_adopted());
        let made = entries.map(|e| e.created_ms()).min();
        let made = made.map(|at| self.exchange_clock(at));
        let since = self.copied_since().into_iter().chain(made).min();
        if let Some(last) = since.filter(|last| !listed.iter().any(|fill| fill.time <= *last)) {
            self.read_missed_fills(last.saturating_sub(OVERLAP_MS));
        }
    }

    /// Reads the account's fills since `from` (LIVE): the answer comes back as [`CoreMsg::MissedFills`].
    fn read_missed_fills(&mut self, from: u64) {
        let Some(user) = self.user.filter(|_| !self.offline) else {
            return;
        };
        self.missed_fills.reading = true;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let mut read = None;
            for pause in READ_TRIES_S {
                tokio::time::sleep(Duration::from_secs(pause)).await;
                let mut pages = FillPages::new(from);
                while let Some(start) = pages.next_start() {
                    let request = json!({ "type": "userFillsByTime", "user": user.to_hex(), "startTime": start, "aggregateByTime": false });
                    match client.info::<Vec<UserFill>>(request).await {
                        Ok(page) => pages.take(page),
                        Err(_) => pages.fail(),
                    }
                }
                read = pages.finish();
                if read.is_some() {
                    break;
                }
            }
            let _ = tx.send(CoreMsg::MissedFills(read));
        });
    }

    /// The fills since the journal's last one, as the exchange lists them by time (`None`: they could not be read).
    pub(super) fn missed_fills_read(&mut self, read: Option<Vec<UserFill>>, now: u64) {
        self.missed_fills.reading = false;
        let Some(read) = read else {
            tracing::warn!("the fills made while KERF was closed could not all be read: the journal has the newest ones only, the next start reads the rest");
            self.write_missed_fills(now);
            self.copied_unread();
            return;
        };
        let mut away = Vec::new();
        let mut fired = Vec::new();
        for fill in read {
            let kept = self.missed_fills.known.contains(&fill.tid)
                || self.missed_fills.rows.iter().any(|row| row.tid == fill.tid);
            // (a fill of this session is the stream's and the re-sync's, not one from before)
            if !self.fill_is_history(&fill) {
                continue;
            }
            away.push(copy_desk::AwayFill::from(&fill));
            let cloid = fill.cloid.as_deref().and_then(Cloid::from_hex);
            if cloid.is_some_and(|c| self.entry_holding(&c).is_some()) && !self.fill_seen(fill.tid)
            {
                fired.push(fill);
                continue;
            }
            if !kept && self.missed_fills.journal {
                self.missed_fills.known.insert(fill.tid);
                self.seen_tids.insert(fill.tid);
                self.missed_fills.rows.push(fill);
            }
        }
        self.missed_fills.whole = true;
        if self.missed_fills.rows.is_empty() {
            self.forget_the_hole();
        }
        self.missed_fills
            .rows
            .sort_by_key(|fill| (fill.time, fill.tid));
        self.write_missed_fills(now);
        self.copied_while_away(away);
        self.copied_before_done();
        if !fired.is_empty() {
            let text = format!(
                "{} fill(s) of a stop entry that fired while KERF was closed were applied",
                fired.len()
            );
            self.alert(AlertLevel::Info, "", text);
        }
        for fill in fired {
            self.route_user_fill(fill);
        }
    }

    /// The journal has everything up to now: its note goes, or says that the rows are not in the order of time.
    fn forget_the_hole(&self) {
        let Some(journal) = self.journal.as_ref() else {
            return;
        };
        let note = note_of(journal.path());
        let _ = if self.missed_fills.mixed {
            std::fs::write(note, MIXED)
        } else {
            std::fs::remove_file(note)
        };
    }

    /// Writes the kept rows once their markets are known.
    pub(super) fn write_missed_fills(&mut self, now: u64) {
        let missed = &self.missed_fills;
        if missed.rows.is_empty()
            || missed.reading
            || (now.saturating_sub(missed.since_ms) < MARKETS_WAIT_MS
                && missed
                    .rows
                    .iter()
                    .any(|fill| self.universe.get(&fill.coin).is_none()))
        {
            return;
        }
        self.write_missed_fills_now();
    }

    /// Writes the kept rows with what is known of their markets. A new fill is written after them, never before: the
    /// next start looks from the journal's last fill on, and would not look for older rows KERF closed on.
    pub(super) fn write_missed_fills_now(&mut self) {
        let rows = std::mem::take(&mut self.missed_fills.rows);
        if rows.is_empty() {
            return;
        }
        tracing::info!(
            "{} fill(s) made while KERF was closed are written into the journal",
            rows.len()
        );
        for row in rows {
            self.missed_fills.known.insert(row.tid);
            self.write_missed_fill(row);
        }
        if self.missed_fills.whole {
            self.forget_the_hole();
        } else {
            // (a new fill came before the read was in, or it failed)
            self.missed_fills.mixed = true;
        }
        self.state_dirty = true;
    }

    fn write_missed_fill(&mut self, row: UserFill) {
        // the token a spot buy paid its fee in: the market says it, and for one that is not listed any more the fill
        let base = match self.universe.get(&row.coin) {
            Some(market) if market.is_spot() => market.base.clone(),
            None if row.coin.starts_with('@') && row.is_buy() => {
                row.fee_token.clone().unwrap_or_default()
            }
            _ => String::new(),
        };
        let realized = row.closed_pnl.map(to_f64).filter(|pnl| pnl.is_finite());
        let fill = convert_fill(row, &base);
        let (px, sz) = (to_f64(fill.px), to_f64(fill.sz));
        let line = crate::journal::JournalFill {
            t_ms: fill.time_ms,
            tid: fill.tid,
            name: self.display_name(&fill.coin),
            owner: self.owner_of(fill.cloid.as_ref()),
            is_buy: fill.is_buy,
            px,
            sz,
            notional_usd: px * sz,
            maker: !fill.crossed,
            fee_usd: fill.fee,
            builder_fee_usd: fill.builder_fee,
            realized_pnl_usd: realized,
            coin: fill.coin,
            decision_px: None,
            trigger_px: None,
            open_px: None,
            spread_bps: None,
            est: None,
            fill_mid: None,
            kerf_free: false,
            tool: String::new(),
        };
        // (each of the two counts a fill once, whether it hears of it here or from the journal)
        self.day_ledger.add(
            line.tid,
            line.t_ms,
            copy_desk::fill_net(line.realized_pnl_usd, line.fee_usd),
        );
        self.today_row((
            line.tid,
            line.t_ms,
            line.coin.clone(),
            line.maker,
            line.notional_usd,
            line.fee_usd,
            line.builder_fee_usd,
        ));
        if let Some(journal) = self.journal.as_mut() {
            journal.append_fill(line);
        }
    }
}

#[cfg(test)]
#[path = "core_journal_gap_tests.rs"]
mod tests;

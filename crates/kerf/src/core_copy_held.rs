// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What copying holds open on a follower's account, beside what its person opened there.
//!
//! An account has one position on a market, whoever opened it. When the leader closes a part of
//! its position, the follower closes the same part of what the copy opened, and no more: the
//! person's own part stays. The size comes from the copied orders' own fills, so an open that
//! filled in part, a cap, a deposit or a withdrawal between the trades (Equity %) change nothing
//! about the close: a full close of the leader takes all of it.
//!
//! A position is netted, so what is held here is on the position's side and never above it:
//!
//! * a copied fill adds to it or takes from it. The copy opens nothing against the person's own
//!   position: that would close it. (One that crosses the person's order on its way counts as what
//!   the exchange makes of it: it closes that position first, and only the rest is the copy's.)
//! * any other fill (by hand, a stop, a bot, a liquidation) that closes takes the person's own
//!   part first, then the copy's.
//!
//! Live it is kept in the account's standing file, so a restart in the middle of copying goes on
//! from it. What is held and the fills it was counted from are one state of the file
//! ([`Core::copied_save`], once at the end of whatever changed them): KERF may be killed at any
//! moment, and the next start counts each fill one time. The paper exchange starts empty after a restart, and so does this.

use super::*;

const SECTION: &str = "copied_positions";
/// The section of the copied orders on their way.
const SENT: &str = "copied_orders";

/// The part of a leader's position that a close left out is worth less than this: all of it.
const WHOLE: f64 = 1.0 - 1e-9;

/// What the copies of one leader hold open on a market.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Held {
    leader: String,
    /// signed size
    szi: Decimal,
    /// of it, the closes that were under $10 and not sent: they go with the next one
    #[serde(default)]
    small: Decimal,
    /// the exchange's time of the newest fill counted
    at_ms: u64,
}

#[derive(Debug, Default)]
pub(super) struct HeldBook {
    /// market -> what copying holds there
    by: BTreeMap<String, Held>,
    /// the standing file was read
    read: bool,
    /// copied orders counted from a state of the account, whose fills are still to come
    counted: VecDeque<Counted>,
    /// the copied orders that were on their way when KERF was closed: their fills are among those
    /// the exchange lists on connecting
    before: Vec<Sent>,
    /// the exchange has listed them: the file needs none of `before` any more
    listed: bool,
    /// fills kept until all those made while KERF was closed are read: counted out of their order, an older one would
    /// say nothing any more
    early: Vec<AwayFill>,
}

/// A copied order on its way, as it is kept over a restart.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Sent {
    cloid: String,
    coin: String,
    leader: String,
    /// its fills that are counted already, by their ids: the exchange lists them again on every
    /// connecting, and those of one order carry one time
    #[serde(default)]
    tids: Vec<u64>,
    /// when it was sent, by the exchange's clock (0: a file of before 1.3.0)
    #[serde(default)]
    at_ms: u64,
}

/// A fill of the account from before this session.
#[derive(Debug, Clone, Default)]
pub(in crate::core) struct AwayFill {
    tid: u64,
    time: u64,
    coin: String,
    /// the position before it
    start: Option<Decimal>,
    /// signed
    size: Decimal,
    cloid: Option<String>,
}

impl From<&UserFill> for AwayFill {
    fn from(fill: &UserFill) -> Self {
        AwayFill {
            tid: fill.tid,
            time: fill.time,
            coin: fill.coin.clone(),
            start: fill.start_position,
            size: if fill.is_buy() { fill.sz } else { -fill.sz },
            cloid: fill.cloid.clone(),
        }
    }
}

/// A copied order whose fills were counted before the stream brought them.
#[derive(Debug)]
struct Counted {
    coin: String,
    cloid: Cloid,
    /// the size of its fills still to come
    left: Decimal,
    /// the time that stands in [`Held`] until they do
    at_ms: u64,
}

/// How many of them are remembered.
const MAX_COUNTED: usize = 256;

#[cfg(test)]
impl HeldBook {
    /// No fill that is counted already is still waited for.
    pub(super) fn is_settled(&self) -> bool {
        self.counted.is_empty()
    }
}

/// A copied order: `order` as the copier sized it, and what it follows. Its closing part is
/// `part` of what the copies of `leader` hold on the market (`order.reduce_sz` is not read).
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct FollowOrder {
    pub order: CopyOrderParams,
    pub leader: String,
    /// the part of its position the leader closed, 0 to 1
    pub part: f64,
}

fn opposite(a: Decimal, b: Decimal) -> bool {
    !a.is_zero() && !b.is_zero() && a.is_sign_positive() != b.is_sign_positive()
}

fn toward(side: Decimal, size: Decimal) -> Decimal {
    if side.is_sign_positive() {
        size
    } else {
        -size
    }
}

/// `held` cut to the account's position: on its side and never above it.
fn within(held: Decimal, position: Decimal) -> Decimal {
    if position.is_zero() || opposite(held, position) {
        Decimal::ZERO
    } else {
        toward(held, held.abs().min(position.abs()))
    }
}

/// What the copy holds after a copied fill of `fill` (signed) on a position of `start` (`None`:
/// not told, nothing of the person's own is reckoned with).
fn after_copied(held: Decimal, fill: Decimal, start: Option<Decimal>) -> Decimal {
    let against = if opposite(held, fill) {
        held.abs()
    } else {
        Decimal::ZERO
    };
    let rest = fill.abs() - against;
    if rest <= Decimal::ZERO {
        return held + fill;
    }
    // what is left of the fill closes the person's own position before it opens anything
    let own = start
        .filter(|start| opposite(*start, fill))
        .map_or(Decimal::ZERO, |start| {
            (start.abs() - against).max(Decimal::ZERO)
        });
    let opened = toward(fill, (rest - own).max(Decimal::ZERO));
    if against.is_zero() {
        held + opened
    } else {
        opened
    }
}

impl Core {
    /// Reads what an earlier session left, once.
    pub(in crate::core) fn copied_restore(&mut self) {
        if std::mem::replace(&mut self.copy_book.held.read, true) {
            return;
        }
        if self.exec_mode == ExecMode::Live {
            self.copy_book.held.by = self.standing.get(SECTION).unwrap_or_default();
            self.copy_book.held.before = self.standing.get(SENT).unwrap_or_default();
            return;
        }
        for section in [SECTION, SENT] {
            if let Err(error) = self.standing.clear(section) {
                tracing::warn!("what copying held was not cleared: {error}");
            }
        }
    }

    /// Keeps what copying holds and the copied orders on their way over a restart (live): a fill
    /// that comes while KERF is closed is the copy's then, and closes with its leader. Called when
    /// a fill, an answer or a state is counted to its end, never in the middle.
    pub(super) fn copied_save(&mut self) {
        if self.exec_mode != ExecMode::Live {
            return;
        }
        self.copied_restore();
        let held = &self.copy_book.held;
        let mut sent = if held.listed {
            Vec::new()
        } else {
            held.before.clone()
        };
        let on_way = self.copy_book.unsettled.values();
        sent.extend(on_way.filter_map(|u| {
            Some(Sent {
                cloid: u.cloid.to_hex(),
                coin: u.coin.clone(),
                leader: u.why.leader.clone()?,
                tids: u.tids.clone(),
                at_ms: self.exchange_clock(u.sent_ms),
            })
        }));
        sent.sort_by(|a, b| a.cloid.cmp(&b.cloid));
        let by = &self.copy_book.held.by;
        let written = [
            (!by.is_empty()).then(|| serde_json::to_value(by)),
            (!sent.is_empty()).then(|| serde_json::to_value(&sent)),
        ]
        .into_iter()
        .map(|section| section.unwrap_or(Ok(Value::Null)))
        .collect::<Result<Vec<Value>, _>>()
        .map_err(|error| error.to_string())
        .and_then(|values| {
            self.standing
                .set_together([SECTION, SENT].into_iter().zip(values).collect())
        });
        if let Err(error) = written {
            tracing::warn!("what copying holds is not saved: {error}");
        }
    }

    /// Waits until the file has what copying holds: the core of another account or mode may read
    /// the same file next.
    pub(in crate::core) fn copied_flush(&mut self) {
        if let Err(error) = self.standing.flush() {
            tracing::warn!("what copying holds is not saved: {error}");
        }
    }

    /// Sets what is held on `coin`. The caller saves it.
    fn copied_set(&mut self, coin: &str, mut held: Held) {
        held.small = held.small.min(held.szi.abs());
        if held.szi.is_zero() {
            self.copy_book.held.by.remove(coin);
        } else {
            self.copy_book.held.by.insert(coin.to_string(), held);
        }
    }

    /// What copying holds on `coin` (signed), and whom it was copied from.
    pub(super) fn copied_from(&self, coin: &str) -> Option<(Decimal, &str)> {
        let held = self.copy_book.held.by.get(coin)?;
        Some((held.szi, &held.leader))
    }

    #[cfg(test)]
    pub(super) fn copied_szi(&self, coin: &str) -> Decimal {
        self.copied_from(coin).map_or(Decimal::ZERO, |(szi, _)| szi)
    }

    /// `fill` (signed) of a copied order of `leader`.
    pub(super) fn copied_fill(
        &mut self,
        coin: &str,
        leader: &str,
        fill: Decimal,
        start: Option<Decimal>,
        at_ms: u64,
    ) {
        self.copied_restore();
        let mut held = self
            .copy_book
            .held
            .by
            .get(coin)
            .filter(|held| held.leader == leader)
            .cloned()
            .unwrap_or_else(|| Held {
                leader: leader.to_string(),
                ..Held::default()
            });
        let side_before = held.szi;
        held.szi = after_copied(held.szi, fill, start);
        if opposite(side_before, held.szi) {
            held.small = Decimal::ZERO;
        }
        held.at_ms = held.at_ms.max(at_ms);
        self.copied_set(coin, held);
    }

    /// A state of the account shows what the copied order `cloid` filled, and `rest` (signed) of it
    /// was not on the stream yet: it is counted now, at the exchange's time `at_ms` of that state,
    /// and its fills are nothing new when they come.
    pub(super) fn copied_shown(
        &mut self,
        coin: &str,
        leader: &str,
        cloid: Cloid,
        rest: Decimal,
        start: Decimal,
        at_ms: u64,
    ) {
        if rest.is_zero() {
            return;
        }
        self.copied_fill(coin, leader, rest, Some(start), at_ms);
        let counted = &mut self.copy_book.held.counted;
        if counted.len() >= MAX_COUNTED {
            counted.pop_front();
        }
        counted.push_back(Counted {
            coin: coin.to_string(),
            cloid,
            left: rest.abs(),
            at_ms,
        });
    }

    /// Whether this is a fill [`Core::copied_shown`] has counted. Once the last of them is here its
    /// own time takes the place of the state's, which may be later than a close by hand right after
    /// it.
    pub(super) fn copied_late(&mut self, fill: &Fill, at_ms: u64) -> bool {
        let held = &mut self.copy_book.held;
        let Some(at) = held
            .counted
            .iter()
            .position(|counted| fill.cloid == Some(counted.cloid))
        else {
            return false;
        };
        held.counted[at].left -= fill.sz;
        if held.counted[at].left > Decimal::ZERO {
            return true;
        }
        let stood = held.counted.remove(at).map(|counted| counted.at_ms);
        if held.counted.iter().any(|counted| counted.coin == fill.coin) {
            return true;
        }
        if let Some(mut known) = held.by.get(&fill.coin).cloned() {
            if Some(known.at_ms) == stood {
                known.at_ms = at_ms;
                self.copied_set(&fill.coin, known);
            }
        }
        true
    }

    /// Any other fill of the account: `positions` are what it held before and after it, as far as
    /// they are known. An older fill than the newest one counted says nothing new.
    pub(super) fn copied_other_fill(
        &mut self,
        coin: &str,
        positions: [Option<Decimal>; 2],
        at_ms: u64,
    ) {
        self.copied_restore();
        let Some(mut held) = self.copy_book.held.by.get(coin).cloned() else {
            return;
        };
        if at_ms < held.at_ms {
            return;
        }
        for position in positions.into_iter().flatten() {
            held.szi = within(held.szi, position);
        }
        held.at_ms = at_ms;
        self.copied_set(coin, held);
    }

    /// The account's fills from while KERF was closed, as the exchange lists them on connecting:
    /// what was closed meanwhile (from another client, by a stop) is not the copy's any more, and
    /// what a copied order filled after KERF was closed is.
    ///
    /// That list is short. When it does not go back to where KERF was closed, nothing is counted before the time between
    /// is read (`core_journal_gap.rs`), and copying does not start ([`Core::copied_waits`]).
    pub(in crate::core) fn copied_while_away(&mut self, mut fills: Vec<AwayFill>) {
        self.copied_restore();
        if !self.copied_any() {
            return;
        }
        if self.missed_fills.reading() {
            self.copy_book.held.early.append(&mut fills);
            return;
        }
        fills.append(&mut self.copy_book.held.early);
        let mut told = HashSet::new();
        fills.retain(|fill| told.insert(fill.tid));
        fills.sort_by_key(|fill| fill.time);
        for fill in fills {
            let (coin, start) = (&fill.coin, fill.start);
            let cloid = fill.cloid.as_deref().unwrap_or_default();
            if self.copied_before(coin, cloid, fill.tid, fill.size, start, fill.time) {
                continue;
            }
            // the newest fill counted is in the list too
            let known = self.copy_book.held.by.get(coin).map(|held| held.at_ms);
            if known.is_some_and(|at| fill.time > at) {
                let after = start.map(|start| start + fill.size);
                self.copied_other_fill(coin, [start, after], fill.time);
            }
        }
        self.copied_save();
    }

    /// Keeps a fill of this session until the ones made while KERF was closed are counted. False: it is counted now.
    pub(super) fn copied_kept(
        &mut self,
        fill: &Fill,
        size: Decimal,
        start: Option<Decimal>,
        at_ms: u64,
    ) -> bool {
        self.copied_restore();
        let waits = self.missed_fills.reading() && self.copied_any();
        if waits {
            self.copy_book.held.early.push(AwayFill {
                tid: fill.tid,
                time: at_ms,
                coin: fill.coin.clone(),
                start,
                size,
                cloid: fill.cloid.map(|cloid| cloid.to_hex()),
            });
        }
        waits
    }

    /// Whether an earlier session left anything to count the fills of the time between for.
    fn copied_any(&self) -> bool {
        let held = &self.copy_book.held;
        !held.by.is_empty() || !held.before.is_empty()
    }

    /// Whether it is not known yet what copying holds (live): the fills made while KERF was closed are not all counted.
    /// Copying does not start before (`desks_group::lacks`): it would leave the copy's part open, or close the person's.
    pub(super) fn copied_waits(&self) -> bool {
        let held = &self.copy_book.held;
        self.exec_mode == ExecMode::Live
            && self.copied_any()
            && (!held.listed || self.missed_fills.reading())
    }

    /// The newest moment the file of the copying knows of: the fills since are the ones it may lack.
    pub(in crate::core) fn copied_since(&mut self) -> Option<u64> {
        self.copied_restore();
        let held = &self.copy_book.held;
        let times = held.by.values().map(|held| held.at_ms);
        let sent = held.before.iter().map(|order| order.at_ms);
        times.chain(sent).max().filter(|at| *at > 0)
    }

    /// The fills made while KERF was closed could not all be read: what is known of them is counted, and the person is
    /// told to look before copying is started.
    pub(in crate::core) fn copied_unread(&mut self) {
        self.copied_restore();
        if self.copied_any() {
            let held = &self.copy_book.held;
            let on = held.by.keys().cloned();
            let mut coins: Vec<String> = on
                .chain(held.before.iter().map(|order| order.coin.clone()))
                .collect();
            coins.sort();
            coins.dedup();
            let names: Vec<String> = coins.iter().map(|coin| self.display_name(coin)).collect();
            self.alert(
                AlertLevel::Critical,
                "",
                format!(
                    "Hyperliquid did not list all the trades made while KERF was closed, so how much of {} was copied may be wrong. Check it before you start copying",
                    names.join(", ")
                ),
            );
        }
        self.copied_while_away(Vec::new());
        self.copied_before_done();
    }

    /// A fill of a copied order that was on its way when KERF was closed, or when the desk changed
    /// its account or its mode: the copy's, and counted once, however often the exchange tells of
    /// it (it lists the fills again after every break of the connection). False: it is no such
    /// order's.
    pub(super) fn copied_before(
        &mut self,
        coin: &str,
        cloid: &str,
        tid: u64,
        size: Decimal,
        start: Option<Decimal>,
        at_ms: u64,
    ) -> bool {
        // a fill on the stream may be the first thing asked of the file
        self.copied_restore();
        let before = &mut self.copy_book.held.before;
        let Some(order) = before
            .iter_mut()
            .find(|order| order.cloid == cloid && order.coin == coin)
        else {
            return false;
        };
        if order.tids.contains(&tid) {
            return true;
        }
        order.tids.push(tid);
        let leader = order.leader.clone();
        self.copied_fill(coin, &leader, size, start, at_ms);
        true
    }

    /// The exchange has listed the fills on connecting: the file forgets the copied orders from
    /// before. This session still knows them: a fill made as the desk changed its account may come
    /// a moment after the list.
    pub(in crate::core) fn copied_before_done(&mut self) {
        if self.missed_fills.reading() && self.copied_any() {
            return;
        }
        let held = &mut self.copy_book.held;
        if !std::mem::replace(&mut held.listed, true) && !held.before.is_empty() {
            self.copied_save();
        }
    }

    /// What an order on side `is_buy` can still close of what the copies of `leader` hold: their
    /// opens on their way counted in, their closes on their way and owed counted out.
    fn copied_open(&self, coin: &str, leader: &str, is_buy: bool) -> Decimal {
        let mine = |u: &&UnsettledCopy| u.coin == coin && u.why.leader.as_deref() == Some(leader);
        let on_way = |reduce_only: bool, side: bool| -> Decimal {
            self.copy_book
                .unsettled
                .values()
                .filter(mine)
                .filter(|u| u.reduce_only == reduce_only && u.is_buy == side)
                .map(UnsettledCopy::pending)
                .sum()
        };
        let owed = self
            .copy_book
            .owed
            .get(coin)
            .filter(|owed| owed.is_buy == is_buy && owed.leader.as_deref() == Some(leader))
            .map_or(Decimal::ZERO, |owed| owed.sz);
        let total = self.copied_closable(coin, leader, is_buy) + on_way(false, !is_buy);
        (total - owed).max(Decimal::ZERO)
    }

    /// What an order on side `is_buy` can close now of what the desk has seen the copies of
    /// `leader` open, their closes on their way counted out.
    pub(super) fn copied_closable(&self, coin: &str, leader: &str, is_buy: bool) -> Decimal {
        let held = self.copy_book.held.by.get(coin);
        let held = held
            .filter(|held| held.leader == leader && held.szi.is_sign_negative() == is_buy)
            .map_or(Decimal::ZERO, |held| held.szi.abs());
        let closing: Decimal = self
            .copy_book
            .unsettled
            .values()
            .filter(|u| u.coin == coin && u.reduce_only && u.is_buy == is_buy)
            .map(UnsettledCopy::pending)
            .sum();
        (held - closing).max(Decimal::ZERO)
    }

    /// Whether an opening order on side `is_buy` would close the person's own position: all that the
    /// copies of `leader` did not open, so what is left from another leader too. While a
    /// copied order is on its way, `position` may have its fill before what copying holds does: it
    /// is the person's only when it is so both with and without that fill.
    pub(super) fn copied_against(
        &self,
        coin: &str,
        leader: &str,
        is_buy: bool,
        position: Decimal,
    ) -> bool {
        let copied = self.copied_from(coin).filter(|(_, from)| *from == leader);
        let own = position - copied.map_or(Decimal::ZERO, |(szi, _)| szi);
        let coming: Decimal = self
            .copy_book
            .unsettled
            .values()
            .filter(|u| u.coin == coin)
            .map(|u| if u.is_buy { u.pending() } else { -u.pending() })
            .sum();
        [own, own - coming]
            .iter()
            .all(|own| !own.is_zero() && own.is_sign_negative() == is_buy)
    }

    /// The closing size of a copied order: the leader's part of what the copy holds. `position`:
    /// the account's own, once it is settled.
    pub(super) fn copied_part(
        &self,
        coin: &str,
        is_buy: bool,
        leader: &str,
        part: f64,
        closable: Option<Decimal>,
        sz_decimals: u32,
    ) -> Decimal {
        let mut open = self.copied_open(coin, leader, is_buy);
        if let Some(closable) = closable {
            open = open.min(closable);
        }
        if part >= WHOLE {
            return open;
        }
        if !part.is_finite() || part <= 0.0 {
            return Decimal::ZERO;
        }
        let small = self.copy_book.held.by.get(coin);
        let small = small.map_or(Decimal::ZERO, |held| held.small).min(open);
        px::round_sz(small + (open - small) * px::from_f64(part), sz_decimals)
    }

    /// The close of `size` was under $10 and stays for the next one (zero: nothing waits).
    pub(super) fn copied_small(&mut self, coin: &str, size: Decimal) {
        if let Some(mut held) = self.copy_book.held.by.get(coin).cloned() {
            if held.small != size {
                held.small = size;
                self.copied_set(coin, held);
                self.copied_save();
            }
        }
    }
}

#[cfg(test)]
#[path = "core_copy_held_tests.rs"]
mod tests;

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
//! Several leaders may be copied on one market, one after another. Each has a part of its own, and
//! its closes close that part alone. A fill that is not the copies' takes from the person's own part
//! first, then from the leader's copied longest ago.
//!
//! Live it is kept in the account's standing file, so a restart in the middle of copying goes on
//! from it. What is held and the fills it was counted from are one state of the file
//! ([`Core::copied_save`], once at the end of whatever changed them): KERF may be killed at any
//! moment, and the next start counts each fill one time. The closes still to be made are in the same
//! state: the next start makes them. The paper exchange starts empty after a restart, and so does this.

use super::*;

const SECTION: &str = "copied_positions";
/// The section of the copied orders on their way.
const SENT: &str = "copied_orders";
/// The section of the closes that the leaders made and this account has still to make.
const OWED: &str = "copied_closes";

/// The part of a leader's position that a close left out is worth less than this: all of it.
const WHOLE: f64 = 1.0 - 1e-9;

/// What the copies of one leader hold open on a market.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Held {
    leader: String,
    /// signed size
    #[serde(deserialize_with = "px::bounded")]
    szi: Decimal,
    /// of it, the closes that were under $10 and not sent: they go with the next one
    #[serde(default, deserialize_with = "px::bounded")]
    small: Decimal,
    /// the exchange's time of the newest fill counted on the market
    at_ms: u64,
    /// in the file only: the parts of the leaders before this one (1.3.0 passes over them, and
    /// drops them with its next change)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    earlier: Vec<Held>,
}

#[derive(Debug, Default)]
pub(super) struct HeldBook {
    /// market -> what copying holds there: a part for each leader, the one that opened last at the end
    by: BTreeMap<String, Vec<Held>>,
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
    /// closes that are owed no more because the exchange said their open did not fill, by its cloid
    lapsed: Vec<(String, OwedClose)>,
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

/// A copied close still to be made, as it is kept over a restart: what was owed, and what was on
/// its way and had not filled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Owing {
    coin: String,
    is_buy: bool,
    #[serde(deserialize_with = "px::bounded")]
    sz: Decimal,
    leader: String,
    slippage_bps: f64,
    source: String,
    /// [`Held::mark`] of the copy it closes, as this was written (none: only its open was on its way)
    #[serde(default)]
    mark: Option<(u64, Decimal)>,
}

/// A fill of the account from before this session.
#[derive(Debug, Clone, Default)]
pub(in crate::core) struct AwayFill {
    pub(super) tid: u64,
    pub(super) time: u64,
    pub(super) coin: String,
    /// the position before it
    pub(super) start: Option<Decimal>,
    /// signed
    pub(super) size: Decimal,
    pub(super) cloid: Option<String>,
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

/// A record of the file, unless it is not one.
fn readable<T: serde::de::DeserializeOwned>(what: &str, record: Value) -> Option<T> {
    serde_json::from_value(record)
        .inspect_err(|error| tracing::warn!("{what}: what copying held is not read: {error}"))
        .ok()
}

impl Held {
    /// What tells whether it has changed since.
    fn mark(&self) -> (u64, Decimal) {
        (self.at_ms, self.szi)
    }
}

impl HeldBook {
    /// The exchange's time of the newest fill counted on a market where copying holds something.
    fn known(&self, coin: &str) -> Option<u64> {
        let parts = self.by.get(coin)?;
        parts.iter().map(|held| held.at_ms).max()
    }
}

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

pub(super) fn opposite(a: Decimal, b: Decimal) -> bool {
    !a.is_zero() && !b.is_zero() && a.is_sign_positive() != b.is_sign_positive()
}

pub(super) fn toward(side: Decimal, size: Decimal) -> Decimal {
    if side.is_sign_positive() {
        size
    } else {
        -size
    }
}

/// `held` cut to the account's position: on its side and never above it.
pub(super) fn within(held: Decimal, position: Decimal) -> Decimal {
    if position.is_zero() || opposite(held, position) {
        Decimal::ZERO
    } else {
        toward(held, held.abs().min(position.abs()))
    }
}

/// Takes `size` off what the copies hold, from the leader copied longest ago first.
fn take_off(parts: &mut [Held], mut size: Decimal) {
    for held in parts {
        let cut = held.szi.abs().min(size).max(Decimal::ZERO);
        held.szi -= toward(held.szi, cut);
        size -= cut;
    }
}

/// The copies of all leaders cut to the account's position: on its side, and together never above it.
fn cut_to(parts: &mut [Held], position: Decimal) {
    for held in parts.iter_mut() {
        held.szi = within(held.szi, position);
    }
    let all: Decimal = parts.iter().map(|held| held.szi.abs()).sum();
    take_off(parts, all - position.abs());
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
            // (each by itself: one that cannot be read must not lose the copies of the other markets)
            let by: BTreeMap<String, Value> = self.standing.get(SECTION).unwrap_or_default();
            let by = by.into_iter().filter_map(|(coin, held)| {
                let mut newest: Held = readable(&coin, held)?;
                let mut parts = std::mem::take(&mut newest.earlier);
                parts.push(newest);
                Some((coin, parts))
            });
            self.copy_book.held.by = by.collect();
            self.copy_book.held.before = self.standing.get(SENT).unwrap_or_default();
            let owing: Vec<Value> = self.standing.get(OWED).unwrap_or_default();
            for owing in owing.into_iter().filter_map(|owed| readable(OWED, owed)) {
                self.copied_owe_again(owing);
            }
            return;
        }
        for section in [SECTION, SENT, OWED] {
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
            self.copied_trim_owed();
            return;
        }
        self.copied_restore();
        self.copied_trim_owed();
        let owing = self.copied_owing();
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
        // one entry a market, as 1.3.0 reads it: the leader that opened last, the ones before in it
        let by = self.copy_book.held.by.iter().filter_map(|(coin, parts)| {
            let (newest, earlier) = parts.split_last()?;
            let earlier = earlier.to_vec();
            let newest = newest.clone();
            Some((coin, Held { earlier, ..newest }))
        });
        let by: BTreeMap<&String, Held> = by.collect();
        let written = [
            (!by.is_empty()).then(|| serde_json::to_value(by)),
            (!sent.is_empty()).then(|| serde_json::to_value(&sent)),
            (!owing.is_empty()).then(|| serde_json::to_value(&owing)),
        ]
        .into_iter()
        .map(|section| section.unwrap_or(Ok(Value::Null)))
        .collect::<Result<Vec<Value>, _>>()
        .map_err(|error| error.to_string())
        .and_then(|values| {
            self.standing
                .set_together([SECTION, SENT, OWED].into_iter().zip(values).collect())
        });
        if let Err(error) = written {
            tracing::warn!("what copying holds is not saved: {error}");
        }
    }

    /// What the copies have still to close: owed, or on its way and not filled. A close on its way
    /// that fills while KERF is closed is taken off again ([`Core::copied_before`]); one that does
    /// not is still to be made.
    fn copied_owing(&self) -> Vec<Owing> {
        let book = &self.copy_book;
        let owed = book.owed.iter();
        let owed = owed.map(|((coin, ..), owed)| (coin, owed.is_buy, owed.sz, owed.why.clone()));
        let on_way = book.unsettled.values().filter(|u| u.reduce_only);
        let on_way = on_way.map(|u| (&u.coin, u.is_buy, u.pending(), u.why.clone()));
        let mut owing: BTreeMap<(&String, String, bool), Owing> = BTreeMap::new();
        for (coin, is_buy, sz, why) in owed.chain(on_way) {
            let Some(leader) = why.leader.filter(|_| !sz.is_zero()) else {
                continue;
            };
            let all = owing
                .entry((coin, leader.clone(), is_buy))
                .or_insert_with(|| Owing {
                    coin: coin.clone(),
                    is_buy,
                    sz: Decimal::ZERO,
                    slippage_bps: why.slippage_bps,
                    source: why.source,
                    mark: self.copied_of(coin, &leader).map(Held::mark),
                    leader,
                });
            all.sz += sz;
        }
        owing.into_values().collect()
    }

    /// A close kept over a restart is owed again. When the copy it closes is not what it was as the
    /// file was written, a KERF that knows nothing of such closes (1.3.0 and before) has traded
    /// since: how much of it is still to be closed nobody knows then, and the person is told.
    fn copied_owe_again(&mut self, owing: Owing) {
        let held = self.copied_of(&owing.coin, &owing.leader);
        if held.map(Held::mark) == owing.mark {
            // (it is late a minute from now: nothing could be sent while KERF was closed)
            let now = now_ms();
            let why = CopyWhy {
                slippage_bps: owing.slippage_bps,
                source: owing.source,
                ..CopyWhy::new(Some(owing.leader.clone()), now)
            };
            let debt = (owing.coin, Some(owing.leader), owing.is_buy);
            let owed = OwedClose::new(owing.is_buy, owing.sz, &why);
            self.copy_book.owed.insert(debt, owed);
            return;
        }
        let name = self.display_name(&owing.coin);
        let side = if owing.is_buy { "short" } else { "long" };
        self.alert(
            AlertLevel::Critical,
            &owing.coin,
            format!(
                "COPY: the leader has closed {} {name} ({side}) that KERF had not closed here yet, and the copy has changed since in another version of KERF. KERF does not close it by itself: if it is still open, close it by hand",
                px::wire(owing.sz)
            ),
        );
    }

    /// A close is owed for as much as the copy holds, and no longer: what the person closed by hand
    /// meanwhile is not taken from what the leader opens next.
    fn copied_trim_owed(&mut self) {
        if self.copied_waits() {
            return;
        }
        let mut cut = Vec::new();
        for (debt, owed) in &self.copy_book.owed {
            let (coin, Some(leader), _) = debt else {
                continue;
            };
            let coming =
                self.copied_on_way(coin, leader, !owed.is_buy, false, UnsettledCopy::pending);
            let most = self.copied_less_closing(coin, leader, owed.is_buy) + coming;
            let most = most.max(Decimal::ZERO);
            if owed.sz > most {
                cut.push((debt.clone(), most));
            }
        }
        for (debt, most) in cut {
            if most.is_zero() {
                self.copy_book.owed.remove(&debt);
            } else if let Some(owed) = self.copy_book.owed.get_mut(&debt) {
                owed.sz = most;
            }
        }
    }

    /// Waits until the file has what copying holds: the core of another account or mode may read
    /// the same file next.
    pub(in crate::core) fn copied_flush(&mut self) {
        if let Err(error) = self.standing.flush() {
            tracing::warn!("what copying holds is not saved: {error}");
        }
    }

    /// Sets what each leader's copies hold on `coin`; the newest fill it is counted from was at
    /// `at_ms`. The caller saves it.
    fn copied_put(&mut self, coin: &str, mut parts: Vec<Held>, at_ms: u64) {
        parts.retain(|held| !held.szi.is_zero());
        for held in &mut parts {
            held.small = held.small.min(held.szi.abs());
            held.at_ms = at_ms;
        }
        if parts.is_empty() {
            self.copy_book.held.by.remove(coin);
        } else {
            self.copy_book.held.by.insert(coin.to_string(), parts);
        }
    }

    /// What the copies of `leader` hold on `coin`.
    fn copied_of(&self, coin: &str, leader: &str) -> Option<&Held> {
        let parts = self.copy_book.held.by.get(coin)?;
        parts.iter().find(|held| held.leader == leader)
    }

    /// What the copies of the leader that opened last hold on `coin` (signed), and who it is.
    pub(super) fn copied_from(&self, coin: &str) -> Option<(Decimal, &str)> {
        let held = self.copy_book.held.by.get(coin)?.last()?;
        Some((held.szi, &held.leader))
    }

    #[cfg(test)]
    pub(super) fn copied_szi(&self, coin: &str) -> Decimal {
        self.copied_from(coin).map_or(Decimal::ZERO, |(szi, _)| szi)
    }

    /// What waits on `coin` for the next close, each part of it under $10.
    #[cfg(test)]
    pub(super) fn copied_too_small(&self, coin: &str) -> Decimal {
        let held = self.copied_from(coin);
        held.and_then(|(_, leader)| self.copied_of(coin, leader))
            .map_or(Decimal::ZERO, |held| held.small)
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
        let held = &self.copy_book.held;
        let known = held.known(coin).unwrap_or(0);
        // a close told after what came after it, that finds nothing of its copy: the position that
        // was counted from had it already
        let closes = start.is_some_and(|at| opposite(at, fill) && at.abs() >= fill.abs());
        let mine = self.copied_of(coin, leader).map(|held| held.szi);
        let late = known > at_ms || (known == at_ms && mine.is_some());
        if closes && late && !mine.is_some_and(|szi| opposite(szi, fill)) {
            return;
        }
        let mut parts = held.by.get(coin).cloned().unwrap_or_default();
        if let Some(start) = start.filter(|_| at_ms > known) {
            // (a close on its way may be in it already, and comes off when it is told)
            let on_way = self.copy_book.unsettled.values().filter(|u| u.coin == coin);
            let closing = on_way.filter(|u| u.reduce_only && u.is_buy == start.is_sign_negative());
            let closing: Decimal = closing.map(UnsettledCopy::pending).sum();
            if start.is_zero() {
                cut_to(&mut parts, start);
            } else {
                cut_to(&mut parts, start + toward(start, closing));
            }
        }
        let at_ms = known.max(at_ms);
        let place = parts.iter().position(|held| held.leader == leader);
        let mut mine = place.map_or_else(
            || Held {
                leader: leader.to_string(),
                ..Held::default()
            },
            |place| parts.remove(place),
        );
        let before = mine.szi;
        mine.szi = after_copied(before, fill, start);
        // what the fill closes beyond the copy's own part is the person's, then the other leaders'
        if let Some(start) = start.filter(|start| opposite(*start, fill)) {
            let closes = if opposite(before, fill) {
                before.abs()
            } else {
                Decimal::ZERO
            };
            let others: Decimal = parts.iter().map(|held| held.szi.abs()).sum();
            let own = (start.abs() - closes - others).max(Decimal::ZERO);
            take_off(&mut parts, fill.abs() - closes - own);
        }
        let turned = opposite(before, mine.szi);
        if turned {
            mine.small = Decimal::ZERO;
        }
        let opened = turned || mine.szi.abs() > before.abs();
        let place = place.filter(|_| !opened).unwrap_or(parts.len());
        parts.insert(place, mine);
        self.copied_put(coin, parts, at_ms);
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
        if held.known(&fill.coin) == stood {
            let parts = held.by.get(&fill.coin).cloned().unwrap_or_default();
            self.copied_put(&fill.coin, parts, at_ms);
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
        let held = &self.copy_book.held;
        if held.known(coin).is_none_or(|known| at_ms < known) {
            return;
        }
        let mut parts = held.by.get(coin).cloned().unwrap_or_default();
        for position in positions.into_iter().flatten() {
            cut_to(&mut parts, position);
        }
        self.copied_put(coin, parts, at_ms);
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
            let known = self.copy_book.held.known(coin);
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
        let times = held.by.values().flatten().map(|held| held.at_ms);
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
            // a close still to be made may be made already, and what is left the person's own
            let copied = self.copy_book.owed.iter();
            let copied = copied.filter(|((_, leader, _), _)| leader.is_some());
            let owed: Vec<String> = copied
                .map(|((coin, ..), o)| format!("{} {}", px::wire(o.sz), self.display_name(coin)))
                .collect();
            let by_hand = if owed.is_empty() {
                String::new()
            } else {
                format!(
                    ". The leader has closed {} that KERF had not closed here yet: if it is still open, close it by hand",
                    owed.join(", ")
                )
            };
            let owed = &mut self.copy_book.owed;
            owed.retain(|(_, leader, _), _| leader.is_none());
            self.alert(
                AlertLevel::Critical,
                "",
                format!(
                    "Hyperliquid did not list all the trades made while KERF was closed, so how much of {} was copied may be wrong. Check it before you start copying{by_hand}",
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
        // the file has this close as still to be made
        let is_buy = size.is_sign_positive();
        let debt = (coin.to_string(), Some(leader.clone()), is_buy);
        self.copy_book.pay(&debt, size.abs());
        self.copied_fill(coin, &leader, size, start, at_ms);
        // the leader has closed this open already
        let lapsed = self.copy_book.held.lapsed.iter_mut();
        if let Some((_, owed)) = lapsed.rev().find(|(of, _)| of == cloid) {
            let sz = owed.sz.min(size.abs());
            owed.sz -= sz;
            let why = owed.why.clone();
            self.owe_into(coin, !is_buy, sz, &why, None);
        }
        true
    }

    /// The close owed against an open that the exchange says did not fill.
    pub(super) fn copied_close_of(&self, open: &UnsettledCopy) -> Option<(String, OwedClose)> {
        let leader = open.why.leader.as_deref().filter(|_| !open.reduce_only)?;
        let owed = self.copy_book.owed_to(&open.coin, leader, !open.is_buy)?;
        Some((open.cloid.to_hex(), owed.clone()))
    }

    /// `closes`: what was owed before the exchange said their opens did not fill. What of it is not
    /// any more is made all the same should a fill come after that word.
    pub(super) fn copied_lapsed(&mut self, closes: Vec<(String, OwedClose)>) {
        for (cloid, mut owed) in closes {
            let before = self.copy_book.held.before.iter();
            let of = before.rev().find(|sent| sent.cloid == cloid);
            let left = of.and_then(|of| self.copy_book.owed_to(&of.coin, &of.leader, owed.is_buy));
            owed.sz -= left.map_or(Decimal::ZERO, |left| left.sz);
            let lapsed = &mut self.copy_book.held.lapsed;
            if lapsed.len() >= MAX_COUNTED {
                lapsed.remove(0);
            }
            lapsed.push((cloid, owed));
        }
    }

    /// The exchange said of an order without an answer that it filled less than its size. Should a
    /// fill of it come after that word, it is the copy's all the same, and comes off what is owed.
    pub(super) fn copied_remember(&mut self, order: &UnsettledCopy) {
        let Some(leader) = order.why.leader.clone() else {
            return;
        };
        let before = &mut self.copy_book.held.before;
        if before.len() >= MAX_COUNTED {
            before.remove(0);
        }
        before.push(Sent {
            cloid: order.cloid.to_hex(),
            coin: order.coin.clone(),
            leader,
            tids: order.tids.clone(),
            at_ms: 0,
        });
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

    /// What the orders of the copies of `leader` on their way may still fill, on one side.
    fn copied_on_way(
        &self,
        coin: &str,
        leader: &str,
        is_buy: bool,
        reduce_only: bool,
        part: fn(&UnsettledCopy) -> Decimal,
    ) -> Decimal {
        self.copy_book
            .unsettled
            .values()
            .filter(|u| u.coin == coin && u.is_of(leader))
            .filter(|u| u.reduce_only == reduce_only && u.is_buy == is_buy)
            .map(part)
            .sum()
    }

    /// What an order on side `is_buy` can still close of what the copies of `leader` hold: their
    /// opens on their way counted in, their closes on their way and owed counted out.
    pub(super) fn copied_open(&self, coin: &str, leader: &str, is_buy: bool) -> Decimal {
        let coming = self.copied_on_way(coin, leader, !is_buy, false, UnsettledCopy::pending);
        self.copied_less_owed(coin, leader, is_buy, coming)
    }

    /// The same without what no answer and no fill has confirmed yet.
    pub(super) fn copied_sure(&self, coin: &str, leader: &str, is_buy: bool) -> Decimal {
        let told = self.copied_on_way(coin, leader, !is_buy, false, UnsettledCopy::told);
        let turning = self.copied_on_way(coin, leader, is_buy, false, UnsettledCopy::pending);
        self.copied_less_owed(coin, leader, is_buy, told - turning)
    }

    fn copied_less_owed(&self, coin: &str, leader: &str, is_buy: bool, coming: Decimal) -> Decimal {
        let owed = self.copy_book.owed_to(coin, leader, is_buy);
        let owed = owed.map_or(Decimal::ZERO, |owed| owed.sz);
        // (a close on its way may be of what is still coming)
        (self.copied_less_closing(coin, leader, is_buy) + coming - owed).max(Decimal::ZERO)
    }

    /// What an order on side `is_buy` can close now of what the desk has seen the copies of
    /// `leader` open, their closes on their way counted out, and so are their opens on that side:
    /// after a turn of the leader one may come before the close that is still owed, and closes too.
    pub(super) fn copied_closable(&self, coin: &str, leader: &str, is_buy: bool) -> Decimal {
        let turning = self.copied_on_way(coin, leader, is_buy, false, UnsettledCopy::pending);
        (self.copied_less_closing(coin, leader, is_buy) - turning).max(Decimal::ZERO)
    }

    fn copied_less_closing(&self, coin: &str, leader: &str, is_buy: bool) -> Decimal {
        let held = self
            .copied_of(coin, leader)
            .filter(|held| held.szi.is_sign_negative() == is_buy)
            .map_or(Decimal::ZERO, |held| held.szi.abs());
        held - self.copied_on_way(coin, leader, is_buy, true, UnsettledCopy::pending)
    }

    /// Whether an opening order on side `is_buy` would close the person's own position: all that the
    /// copies of `leader` did not open, so what is left from another leader too, and what another
    /// order on its way may still bring. While an order of `leader` is on its way, a state may show
    /// its fill before the stream tells of it: what `position` has beyond the fills told is taken
    /// for that fill, as far as it goes.
    pub(super) fn copied_against(
        &self,
        coin: &str,
        leader: &str,
        is_buy: bool,
        position: Decimal,
    ) -> bool {
        let copied = self.copied_of(coin, leader);
        let copied = copied.map_or(Decimal::ZERO, |held| held.szi);
        let own = position - copied;
        let against = |size: &Decimal| !size.is_zero() && size.is_sign_negative() == is_buy;
        let coming = |of_leader: bool, reduce_only: bool| {
            let orders = self.copy_book.unsettled.values().filter(|u| u.coin == coin);
            let orders = orders
                .filter(move |u| u.is_of(leader) == of_leader && u.reduce_only == reduce_only);
            orders.map(UnsettledCopy::coming)
        };
        // a close takes no more than there is; of the others' orders, those the other way may not fill
        let closed: Decimal = coming(true, true).sum();
        let orders = coming(true, false).chain([within(closed, -copied)]);
        let (mut least, mut most) = (Decimal::ZERO, Decimal::ZERO);
        for order in orders {
            least += order.min(Decimal::ZERO);
            most += order.max(Decimal::ZERO);
        }
        // (the oldest one: what came since it was sent may be its fills)
        let on_way = self.copy_book.unsettled.iter();
        let on_way = on_way.filter(|(_, u)| u.coin == coin && u.is_of(leader));
        let first = on_way.min_by_key(|(id, _)| **id);
        let untold = first.map_or(Decimal::ZERO, |(_, u)| position - u.known);
        let own = own - untold.clamp(least, most);
        let others_close: Decimal = coming(false, true).filter(against).sum();
        let others_open: Decimal = coming(false, false).filter(against).sum();
        against(&(own + within(others_close, -own) + others_open))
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
        let small = self.copied_of(coin, leader);
        let small = small.map_or(Decimal::ZERO, |held| held.small).min(open);
        px::round_sz(small + (open - small) * px::from_f64(part), sz_decimals)
    }

    /// An owed close of `size` was under $10: it stays for the next one, beside what waits already.
    pub(super) fn copied_small_too(&mut self, coin: &str, leader: &str, size: Decimal) {
        let waits = self.copied_of(coin, leader).map(|held| held.small);
        self.copied_small(coin, leader, waits.unwrap_or_default() + size);
    }

    /// The close of `size` was under $10 and stays for the next one (zero: nothing waits). When that
    /// is all the copy has left, there may be no next one: the person is told.
    pub(super) fn copied_small(&mut self, coin: &str, leader: &str, size: Decimal) {
        let parts = self.copy_book.held.by.get_mut(coin);
        let held = parts.and_then(|parts| parts.iter_mut().find(|held| held.leader == leader));
        let Some(held) = held else {
            return;
        };
        let size = size.min(held.szi.abs());
        if held.small == size {
            return;
        }
        held.small = size;
        let all = size == held.szi.abs();
        self.copied_save();
        if all {
            let name = self.display_name(coin);
            self.alert(
                AlertLevel::Info,
                coin,
                format!(
                    "COPY: {} {name} of the copy stays open. The leader has closed it, but it is worth under $10 and Hyperliquid takes no order that small beside a position of your own: close it by hand",
                    px::wire(size)
                ),
            );
        }
    }
}

#[cfg(test)]
#[path = "core_copy_held_tests.rs"]
mod tests;

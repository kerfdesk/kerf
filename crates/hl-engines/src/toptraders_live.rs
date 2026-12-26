// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders, live: what the engine does with the fills of a few followed accounts that arrive
//! over a `userFills` stream, and which accounts those few are. No I/O and no clock, like the rest
//! of the engine; the desk owns the connection, the budget of unique users and the queue
//! (`kerf`'s `core_toplive.rs`, `ip_slots.rs`; the frames are `hl_core::watch`).
//!
//! **Two sources, one story.** A followed trader is told by the poll (two reads of the positions,
//! up to a minute apart) and, when they are streamed, by their fills as they happen. The same change
//! must be listed once whichever source gets there first, so the engine keeps for each streamed
//! trader and market the position as the newest news of either source has it (`observed`), and a
//! change is news only when it moves that:
//!
//! * a fill starts where the account was (`startPosition`) and ends at `startPosition +- size`; it
//!   is reported and `observed` moves to its end. A fill that ends where a poll already put the
//!   position, having started somewhere else, was told by that poll: it is counted, not repeated.
//! * a poll that finds the position where `observed` has it says nothing (the stream told it, or
//!   there was no change); one that finds it elsewhere reports the part nobody told, from
//!   `observed` to what it read, as an ordinary poll event.
//!
//! That needs no clock and no window: positions identify what has been said. Small changes that
//! are dust one by one (a TWAP of $500 slices) add up from where the run began (`base`) until the
//! sum is news, as the poll adds them up across a read.
//!
//! **Which accounts.** [`choose_watch`] picks at most as many of the followed traders as the desk's
//! room for unique users allows ([`room`]: the person's setting `live_max`, 4 unless they chose,
//! at most [`LIVE_MAX`]; and at most what is left of the exchange's 10 after the accounts the desks
//! use now and a reserve for other programs on the same address, [`reserve`]): the best ranked
//! among those holding a
//! position on a market the desk shows, then the best ranked among those holding any. A trader
//! stays on the list through changes of the board and of the market on screen unless a better one
//! waits and the place has been held for [`MIN_HOLD_MS`] (hysteresis); when the room shrinks the
//! worst go at once.

use super::*;
use hl_core::watch::WatchFill;
use std::collections::HashSet;

/// Most traders the person may ask to follow live (the ceiling of the setting `live_max`),
/// whatever the room.
pub const LIVE_MAX: usize = 8;
/// What is followed live when the person has not chosen (the setting `live_max`'s default).
pub const LIVE_DEFAULT: usize = 4;
/// What Hyperliquid allows one IP address: unique users across all user-specific subscriptions.
/// ("Rate limits and user limits": "Maximum of 10 unique users across user-specific websocket
/// subscriptions".)
pub const ALLOWANCE: usize = 10;
/// Kept free of the allowance for what the desk cannot count - another program or machine behind
/// the same address, a trader's own bot, with subscriptions of its own - while the setting is at
/// most [`LIVE_DEFAULT`]. It is also the room for a desk that starts before a stream has given its
/// place up.
pub const RESERVE: usize = 3;
/// What is kept free when the person has asked for more than [`LIVE_DEFAULT`] streams, and was
/// told what that leaves others: one place, for a desk that starts.
pub const RESERVE_ASKED: usize = 1;
/// A place is held at least this long before a better trader may take it.
pub const MIN_HOLD_MS: u64 = 5 * 60_000;
/// Places change hands at most this often.
pub const SWAP_EVERY_MS: u64 = 60_000;
/// ... and only for a trader this many ranks better (in the same tier).
pub const SWAP_RANKS: usize = 3;
/// Trade ids remembered per trader, to recognise a fill that comes twice.
pub const SEEN_TIDS: usize = 1_024;

/// The places of the allowance kept free for others at the setting `live_max`: [`RESERVE`] while it
/// is at most [`LIVE_DEFAULT`], [`RESERVE_ASKED`] above (a choice the person was warned about).
pub fn reserve(live_max: usize) -> usize {
    if live_max <= LIVE_DEFAULT {
        RESERVE
    } else {
        RESERVE_ASKED
    }
}

/// Streams the desk may hold: the setting `live_max` (at most [`LIVE_MAX`]), or what is left of
/// the allowance after the unique users the desks use (`desk_users`) and the reserve, whichever is
/// less. Never negative.
pub fn room(desk_users: usize, live_max: usize) -> usize {
    ALLOWANCE
        .saturating_sub(desk_users)
        .saturating_sub(reserve(live_max))
        .min(live_max.min(LIVE_MAX))
}

/// The places of the allowance that stay with other programs on the same address when every
/// stream the setting allows is open (the least they have).
pub fn others_left(desk_users: usize, live_max: usize) -> usize {
    ALLOWANCE
        .saturating_sub(desk_users)
        .saturating_sub(room(desk_users, live_max))
}

/// What the person is told about a setting above [`LIVE_DEFAULT`]: how little it leaves others.
/// `None` at the default and below, where at least [`RESERVE`] places stay free.
pub fn others_warning(desk_users: usize, live_max: usize) -> Option<String> {
    if live_max <= LIVE_DEFAULT {
        return None;
    }
    let left = others_left(desk_users, live_max);
    let noun = if left == 1 {
        "streamed account"
    } else {
        "streamed accounts"
    };
    Some(format!(
        "Other programs on this IP address will have {left} {noun} left."
    ))
}

/// Two sizes are the same position (the stream's sum and the poll's text differ in the last bits).
pub fn same_size(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-7 + 1e-9 * a.abs().max(b.abs())
}

/// What the stream has told of one trader.
#[derive(Debug, Clone, Default)]
pub struct LiveTrack {
    seen: HashSet<u64>,
    order: VecDeque<u64>,
    /// the signed size of each market as the newest news of either source has it
    observed: HashMap<String, f64>,
    /// where a run of changes that is not news yet began
    base: HashMap<String, f64>,
    /// the last message of the stream (the desk's clock)
    pub last_ms: Option<u64>,
    pub messages: u64,
    pub fills: u64,
}

impl LiveTrack {
    /// `false` for a trade id seen before.
    fn remember(&mut self, tid: u64) -> bool {
        if !self.seen.insert(tid) {
            return false;
        }
        self.order.push_back(tid);
        while self.order.len() > SEEN_TIDS {
            if let Some(old) = self.order.pop_front() {
                self.seen.remove(&old);
            }
        }
        true
    }
}

/// What the live part has done since the switch was turned on.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct LiveStats {
    /// events made from fills
    pub events: u64,
    /// fills taken in (new trade ids)
    pub fills: u64,
    /// fills that came again (a trade id seen before)
    pub repeated: u64,
    /// fills that ended where a read had already put the position: told by the poll
    pub told_by_poll: u64,
    /// changes a read found that the stream had told
    pub told_by_stream: u64,
    pub snapshots: u64,
    /// messages of a trader that is not followed live (late, after the stream was given up)
    pub unattributed: u64,
}

/// A followed trader that could be streamed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub address: Address,
    pub rank: usize,
    /// 0: holds a position on a market the desk shows; 1: holds some position
    pub tier: u8,
}

/// The change of the set followed live.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// the whole set after the change, best first
    pub keep: Vec<Address>,
    pub add: Vec<Address>,
    pub drop: Vec<Address>,
    /// a place changed hands for a better trader (not because the room shrank)
    pub swapped: bool,
}

/// Which traders to stream: at most `min(room, LIVE_MAX)`, the best by (tier, rank). `held` are
/// the places in use, with the time each was taken. See the module's notes for the hysteresis.
pub fn choose_watch(
    candidates: &[Candidate],
    held: &[(Address, u64)],
    room: usize,
    now: u64,
    last_swap_ms: u64,
) -> Plan {
    let limit = room.min(LIVE_MAX);
    // a trader held that no longer holds a position is the worst of all, until something takes the place
    let key_of = |address: &Address| -> (u8, usize) {
        candidates
            .iter()
            .find(|c| c.address == *address)
            .map_or((2, usize::MAX), |c| (c.tier, c.rank))
    };
    let mut keep: Vec<(Address, (u8, usize))> = held
        .iter()
        .map(|(address, _)| (*address, key_of(address)))
        .collect();
    keep.sort_by_key(|(_, key)| *key);
    let mut drop = Vec::new();
    // the room shrank: the worst go first, held for long or not
    while keep.len() > limit {
        if let Some((address, _)) = keep.pop() {
            drop.push(address);
        }
    }
    let mut rest: Vec<&Candidate> = candidates
        .iter()
        .filter(|c| !keep.iter().any(|(a, _)| *a == c.address))
        .collect();
    rest.sort_by_key(|c| (c.tier, c.rank));
    let mut add = Vec::new();
    let mut waiting = rest.into_iter();
    while keep.len() < limit {
        let Some(c) = waiting.next() else { break };
        keep.push((c.address, (c.tier, c.rank)));
        add.push(c.address);
    }
    // every place is taken: a place held long enough goes to a trader who is clearly better
    let mut swapped = false;
    if limit > 0 && keep.len() >= limit && now.saturating_sub(last_swap_ms) >= SWAP_EVERY_MS {
        let since = |address: &Address| held.iter().find(|(a, _)| a == address).map(|(_, t)| *t);
        let worst_old = keep
            .iter()
            .filter(|(a, _)| since(a).is_some_and(|t| now.saturating_sub(t) >= MIN_HOLD_MS))
            .max_by_key(|(_, key)| *key)
            .cloned();
        if let (Some(c), Some((worst, key))) = (waiting.next(), worst_old) {
            let better = c.tier < key.0 || (c.tier == key.0 && c.rank + SWAP_RANKS <= key.1);
            if better {
                keep.retain(|(a, _)| *a != worst);
                keep.push((c.address, (c.tier, c.rank)));
                drop.push(worst);
                add.push(c.address);
                swapped = true;
            }
        }
    }
    keep.sort_by_key(|(_, key)| *key);
    Plan {
        keep: keep.into_iter().map(|(address, _)| address).collect(),
        add,
        drop,
        swapped,
    }
}

impl TopTraders {
    pub fn live_stats(&self) -> &LiveStats {
        &self.live_stats
    }

    pub fn is_live(&self, address: &Address) -> bool {
        self.live.contains_key(address)
    }

    /// Traders followed live now, and what each stream has told so far: (address, rank, messages,
    /// fills, last message).
    pub fn live_traders(&self) -> Vec<(Address, usize, u64, u64, Option<u64>)> {
        self.traders
            .iter()
            .enumerate()
            .filter_map(|(i, t)| {
                let track = self.live.get(&t.row.address)?;
                Some((
                    t.row.address,
                    i + 1,
                    track.messages,
                    track.fills,
                    track.last_ms,
                ))
            })
            .collect()
    }

    /// The traders that could be streamed now: those whose positions have been read and who hold
    /// one, the ones with a position on a market in `shown` first.
    pub fn watch_candidates(&self, shown: &[String]) -> Vec<Candidate> {
        self.traders
            .iter()
            .enumerate()
            .filter_map(|(i, t)| {
                let profile = t.profile.as_ref()?;
                let mut open = profile.positions.iter().filter(|p| p.szi != 0.0);
                let on_shown = open.clone().any(|p| shown.contains(&p.coin));
                let tier = if on_shown {
                    0
                } else if open.next().is_some() {
                    1
                } else {
                    return None;
                };
                Some(Candidate {
                    address: t.row.address,
                    rank: i + 1,
                    tier,
                })
            })
            .collect()
    }

    /// The traders followed live are exactly `addresses` (those on the list of followed traders).
    /// A trader who is new to it starts from the positions of the last read; one who leaves it goes
    /// back to being polled only, and what the stream knew of them is forgotten.
    pub fn set_live(&mut self, addresses: &[Address]) {
        self.live.retain(|a, _| addresses.contains(a));
        for address in addresses {
            if self.live.contains_key(address) {
                continue;
            }
            let Some(trader) = self.traders.iter().find(|t| t.row.address == *address) else {
                continue;
            };
            let mut track = LiveTrack::default();
            if let Some(profile) = &trader.profile {
                for p in profile.positions.iter().filter(|p| p.szi != 0.0) {
                    track.observed.insert(p.coin.clone(), p.szi);
                }
            }
            self.live.insert(*address, track);
        }
        self.dirty = true;
    }

    /// The snapshot that follows a subscription: its trade ids are remembered so that a fill that
    /// comes again is not taken for a new one, and it is never an event.
    pub fn on_live_snapshot(&mut self, address: Address, tids: &[u64], now: u64) {
        let Some(track) = self.live.get_mut(&address) else {
            self.live_stats.unattributed += 1;
            return;
        };
        for tid in tids {
            track.remember(*tid);
        }
        track.messages += 1;
        track.last_ms = Some(now);
        self.live_stats.snapshots += 1;
        self.dirty = true;
    }

    /// Fills of a followed trader that came over the stream; `recv_ms` is the wall clock they were
    /// read at (to say how long after the fill the desk heard of it). Returns the events made.
    pub fn on_live_fills(
        &mut self,
        address: Address,
        fills: &[WatchFill],
        recv_ms: u64,
        now: u64,
    ) -> usize {
        let Some(at) = self.traders.iter().position(|t| t.row.address == address) else {
            self.live_stats.unattributed += 1;
            return 0;
        };
        let rank = at + 1;
        let mut fresh: Vec<&WatchFill> = Vec::with_capacity(fills.len());
        let mut repeated = 0;
        {
            let Some(track) = self.live.get_mut(&address) else {
                self.live_stats.unattributed += 1;
                return 0;
            };
            track.messages += 1;
            track.last_ms = Some(now);
            for fill in fills {
                if track.remember(fill.tid) {
                    fresh.push(fill);
                } else {
                    repeated += 1;
                }
            }
            track.fills += fresh.len() as u64;
        }
        self.live_stats.repeated += repeated;
        self.live_stats.fills += fresh.len() as u64;
        self.dirty = true;
        fresh.sort_by_key(|f| f.time);

        // the fills of one market in one message are one change
        let mut groups: Vec<(&str, Vec<&WatchFill>)> = Vec::new();
        for fill in fresh {
            match groups.iter_mut().find(|(coin, _)| *coin == fill.coin) {
                Some((_, group)) => group.push(fill),
                None => groups.push((fill.coin.as_str(), vec![fill])),
            }
        }
        let mut made = 0;
        for (coin, group) in groups {
            let (first, last) = (group[0], group[group.len() - 1]);
            let (size, notional) = group
                .iter()
                .fold((0.0, 0.0), |(s, n), f| (s + f.sz, n + f.sz * f.px));
            let px = notional / size;
            let after = last.end_position();
            let closed_pnl: f64 = group.iter().map(|f| f.closed_pnl).sum();
            let Some(track) = self.live.get_mut(&address) else {
                break;
            };
            let known = track.observed.get(coin).copied();
            // a read already put the position where this fill ends, from somewhere else: told
            if known.is_some_and(|k| same_size(after, k) && !same_size(first.start_position, k)) {
                self.live_stats.told_by_poll += 1;
                continue;
            }
            track.observed.insert(coin.to_string(), after);
            let before = track
                .base
                .get(coin)
                .copied()
                .or(known)
                .unwrap_or(first.start_position);
            let Some(judged) = judge(before, after, px, Some(px)) else {
                // dust, so far: the run is kept from where it began
                if same_size(before, after) {
                    track.base.remove(coin);
                } else {
                    track.base.insert(coin.to_string(), before);
                }
                continue;
            };
            track.base.remove(coin);
            let delay = recv_ms.saturating_sub(last.time);
            let event = self.make_event(
                at,
                rank,
                coin,
                (before, after),
                &judged,
                delay,
                now,
                Origin::Fill {
                    time_ms: last.time,
                    dir: last.dir.clone(),
                    closed_pnl,
                    fills: group.len() as u32,
                },
            );
            self.push_event(event);
            self.live_stats.events += 1;
            made += 1;
        }
        made
    }

    /// The events a read of a trader that is followed live adds to what the stream said: only
    /// what moved the position away from where the newest news had it.
    pub(super) fn diff_live(
        &mut self,
        rank: usize,
        at: usize,
        previous: &Profile,
        next: &Profile,
        now: u64,
    ) -> Vec<TopEvent> {
        let mut coins: Vec<&str> = previous
            .positions
            .iter()
            .chain(next.positions.iter())
            .map(|p| p.coin.as_str())
            .collect();
        coins.sort_unstable();
        coins.dedup();
        let since_ms = next.fetched_ms.saturating_sub(previous.fetched_ms);
        let address = self.traders[at].row.address;
        let mut found = Vec::new();
        for coin in coins {
            let (old, new) = (previous.position(coin), next.position(coin));
            let (was, now_pos) = (old.map_or(0.0, |p| p.szi), new.map_or(0.0, |p| p.szi));
            let Some(track) = self.live.get_mut(&address) else {
                break;
            };
            let known = track.observed.get(coin).copied().unwrap_or(was);
            track.observed.insert(coin.to_string(), now_pos);
            if same_size(known, now_pos) {
                if track.base.get(coin).is_some_and(|b| same_size(*b, now_pos)) {
                    track.base.remove(coin);
                }
                if !same_size(was, now_pos) {
                    self.live_stats.told_by_stream += 1;
                }
                continue;
            }
            let before = track.base.get(coin).copied().unwrap_or(known);
            match judge(
                before,
                now_pos,
                poll_mark(old, new),
                new.map(|p| p.entry_px),
            ) {
                None => {
                    if same_size(before, now_pos) {
                        track.base.remove(coin);
                    } else {
                        track.base.insert(coin.to_string(), before);
                    }
                }
                Some(judged) => {
                    track.base.remove(coin);
                    found.push(self.make_event(
                        at,
                        rank,
                        coin,
                        (before, now_pos),
                        &judged,
                        since_ms,
                        now,
                        Origin::Poll,
                    ));
                }
            }
        }
        found
    }
}

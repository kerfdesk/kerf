// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The funding ledger: every funding payment of the account booked once, and split between the
//! pairs that held the position it was paid on.
//!
//! A payment reaches the desk more than once (the `userFundings` push, its snapshot after a
//! reconnect, the `userFunding` pages of a recovery) and in no particular order. The ledger keys
//! each one by its settlement time and coin, books the first copy and drops the rest.
//!
//! Attribution: Hyperliquid pays one amount per coin on the whole position (`szi`). A pair owns
//! the part of it its own leg held when the payment was settled: `usdc x leg / szi`. The ledger
//! knows each leg's size at any past moment from the pair's fills, stamped with the exchange's
//! time, so a payment read an hour late is still split by the sizes of its own hour, and one
//! settled after the pair closed finds a leg of zero. What the pairs' shares leave is the
//! account's: another position on the same coin, also one on the other side (a pair short 5
//! next to a manual long of 2 is paid on a net short of 3: the pair's share is 5/3 of the payment
//! and the account's is minus 2/3 of it, which is what each of them earned and paid).
//!
//! A payment is split only once the host says its fill stream is complete past the payment's
//! time; until then it waits, already counted as booked.
//!
//! Cross-check: `cumFunding.sinceOpen` of a position must move by exactly the payments booked for
//! its coin. A difference above a cent that outlasts [`CROSS_CHECK_GRACE_MS`] asks the host to
//! read `userFunding` again; if it is still there after that read, it is reported and the
//! comparison starts over from the exchange's number.
//!
//! Pure: no I/O, no clock. Memory is bounded by [`FundingLedger::raise_floor`], which the host
//! calls as its reads advance.

use hl_core::funding::{FundingKey, FundingPayment};
use rust_decimal::{Decimal, RoundingStrategy};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Hyperliquid reports dollars to six decimals; shares are rounded the same way.
const USDC_DP: u32 = 6;
/// Booked payments and `cumFunding.sinceOpen` agree within a cent (0.01 USDC).
pub fn cross_check_tolerance() -> Decimal {
    Decimal::new(1, 2)
}
/// A difference may be a payment the stream has not delivered yet: it must last this long before
/// `userFunding` is read again.
pub const CROSS_CHECK_GRACE_MS: u64 = 20_000;
/// Payments kept for the cross-check of a coin without an open position (a snapshot that shows
/// the position may still be on its way).
const RECENT_KEEP_MS: u64 = 3 * 3_600_000;

/// The part of one payment a pair owns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FundingShare {
    pub pair: u32,
    /// the pair's signed leg the share was computed on
    pub szi: Decimal,
    /// signed like the payment: negative when the leg paid
    pub usdc: Decimal,
}

/// A payment with its split. What the shares leave is the account's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BookedFunding {
    pub payment: FundingPayment,
    pub shares: Vec<FundingShare>,
}

impl BookedFunding {
    /// What no pair owns.
    pub fn account_usdc(&self) -> Decimal {
        self.payment.usdc - self.shares.iter().map(|s| s.usdc).sum::<Decimal>()
    }

    /// The position no pair owns (zero when the pairs' legs make up all of it).
    pub fn account_szi(&self) -> Decimal {
        self.payment.szi - self.shares.iter().map(|s| s.szi).sum::<Decimal>()
    }
}

/// What became of a payment handed to the ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Offer {
    /// first copy: it will be booked
    Accepted,
    /// booked or waiting already
    Duplicate,
    /// older than what the ledger still tells apart: booked long ago, or from before the desk
    /// kept books
    TooOld,
}

/// The outcome of comparing the booked payments of a coin with the exchange's own total.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CrossCheck {
    Agrees,
    /// a difference, not yet old enough to act on, or a re-read is under way
    Waiting,
    /// read `userFunding` again from this time on
    Reread {
        from_ms: u64,
    },
    /// still different after the re-read: `booked` and `exchange` are what the position received
    /// since the comparison started. `position_changed`: a fill of the coin arrived meanwhile, so
    /// the exchange may be counting from a new opening.
    Differs {
        booked: Decimal,
        exchange: Decimal,
        position_changed: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reread {
    No,
    Asked,
    Done,
}

/// The comparison of one coin, from the last moment both sides agreed.
#[derive(Debug, Clone)]
struct Track {
    /// the exchange's time of the account state the comparison starts from
    anchor_ms: u64,
    /// what the position had received since it opened, at that moment
    base: Decimal,
    /// The first state that did not agree: when it was seen (the host's clock), its time on the
    /// exchange and what it said. A re-read is judged against this state, not a later one, which
    /// may hold a payment settled after the re-read.
    differs: Option<(u64, u64, Decimal)>,
    reread: Reread,
    position_changed: bool,
}

impl Track {
    fn starting_at(anchor_ms: u64, base: Decimal) -> Track {
        Track {
            anchor_ms,
            base,
            differs: None,
            reread: Reread::No,
            position_changed: false,
        }
    }
}

/// One leg of a pair on a perp: its signed size over time, from the pair's fills.
#[derive(Debug, Clone, Default)]
struct Leg {
    /// the size before the first change kept
    base: Decimal,
    /// (the exchange's fill time, signed change), oldest first
    changes: Vec<(u64, Decimal)>,
}

/// The perp legs of one pair.
#[derive(Debug, Clone, Default)]
struct PairLegs {
    by_coin: HashMap<String, Leg>,
    /// from here on the pair no longer owns its positions (it left the desk)
    released_ms: Option<u64>,
}

impl PairLegs {
    fn size_at(&self, coin: &str, time_ms: u64) -> Decimal {
        if self.released_ms.is_some_and(|released| time_ms >= released) {
            return Decimal::ZERO;
        }
        self.by_coin
            .get(coin)
            .map(|leg| leg.size_at(time_ms))
            .unwrap_or_default()
    }
}

impl Leg {
    fn size_at(&self, time_ms: u64) -> Decimal {
        self.base
            + self
                .changes
                .iter()
                .take_while(|(at, _)| *at <= time_ms)
                .map(|(_, change)| *change)
                .sum::<Decimal>()
    }

    fn add(&mut self, time_ms: u64, change: Decimal) {
        // fills arrive in order except after a gap in the stream
        let at = self.changes.partition_point(|(t, _)| *t <= time_ms);
        self.changes.insert(at, (time_ms, change));
    }

    fn fold_before(&mut self, floor_ms: u64) {
        let keep = self.changes.partition_point(|(t, _)| *t < floor_ms);
        self.base += self.changes.drain(..keep).map(|(_, c)| c).sum::<Decimal>();
    }
}

/// Splits `payment` between the pairs whose legs (`claims`: pair, signed size at the payment's
/// time) held part of the position. Legs of zero size get nothing.
pub fn attribute(payment: &FundingPayment, claims: &[(u32, Decimal)]) -> Vec<FundingShare> {
    let (whole, usdc) = (payment.szi, payment.usdc);
    if whole.is_zero() || usdc.is_zero() {
        return Vec::new();
    }
    let claims: Vec<(u32, Decimal)> = claims
        .iter()
        .copied()
        .filter(|(_, size)| !size.is_zero())
        .collect();
    if claims.is_empty() {
        return Vec::new();
    }
    let round =
        |x: Decimal| x.round_dp_with_strategy(USDC_DP, RoundingStrategy::MidpointAwayFromZero);
    let mut shares: Vec<FundingShare> = claims
        .iter()
        .map(|(pair, size)| FundingShare {
            pair: *pair,
            szi: *size,
            usdc: round(usdc * size / whole),
        })
        .collect();
    // When the legs are the whole position nothing is the account's: what rounding left over
    // goes to the largest share, so the shares add up to the payment to the last digit.
    if claims.iter().map(|(_, size)| *size).sum::<Decimal>() == whole {
        let rest = usdc - shares.iter().map(|s| s.usdc).sum::<Decimal>();
        if let Some(largest) = shares.iter_mut().max_by_key(|s| s.szi.abs()) {
            largest.usdc += rest;
        }
    }
    shares
}

#[derive(Debug, Default)]
pub struct FundingLedger {
    /// payments settled before this are not told apart any more
    floor_ms: u64,
    seen: BTreeSet<FundingKey>,
    /// accepted, waiting for the fill stream to pass their time
    pending: BTreeMap<FundingKey, FundingPayment>,
    legs: HashMap<u32, PairLegs>,
    /// accepted payments per coin (time, usdc), for the cross-check
    recent: HashMap<String, Vec<(u64, Decimal)>>,
    tracks: HashMap<String, Track>,
    newest_ms: u64,
}

impl FundingLedger {
    /// A ledger that books payments settled at `floor_ms` or later.
    pub fn new(floor_ms: u64) -> Self {
        FundingLedger {
            floor_ms,
            ..FundingLedger::default()
        }
    }

    /// The same ledger once the host knows from when its payments are its own. The fills of the pairs it has heard
    /// until then stay: a host that waits for the exchange's clock may have opened a pair meanwhile, and a ledger made
    /// anew gave the funding of that pair to the account.
    pub fn begin_at(&mut self, floor_ms: u64) {
        *self = FundingLedger {
            floor_ms,
            legs: std::mem::take(&mut self.legs),
            ..FundingLedger::default()
        };
    }

    pub fn floor_ms(&self) -> u64 {
        self.floor_ms
    }

    /// A payment an earlier session booked (read back from its journal): never booked again.
    pub fn remember(&mut self, time_ms: u64, coin: &str) {
        if time_ms >= self.floor_ms {
            self.seen.insert((time_ms, coin.to_string()));
            self.newest_ms = self.newest_ms.max(time_ms);
        }
    }

    /// A payment from any source.
    pub fn offer(&mut self, payment: FundingPayment) -> Offer {
        if payment.time < self.floor_ms {
            return Offer::TooOld;
        }
        let key = payment.key();
        if !self.seen.insert(key.clone()) {
            return Offer::Duplicate;
        }
        self.newest_ms = self.newest_ms.max(payment.time);
        self.recent
            .entry(payment.coin.clone())
            .or_default()
            .push((payment.time, payment.usdc));
        self.pending.insert(key, payment);
        Offer::Accepted
    }

    /// The settlement time of the newest payment accepted or remembered (0: none).
    pub fn newest_ms(&self) -> u64 {
        self.newest_ms
    }

    /// The oldest payment still waiting to be split.
    pub fn oldest_pending_ms(&self) -> Option<u64> {
        self.pending.keys().next().map(|(time, _)| *time)
    }

    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// A fill of a pair on one of its perp legs: `change` is signed (a buy is positive),
    /// `time_ms` the exchange's time of the fill.
    pub fn on_pair_fill(&mut self, pair: u32, coin: &str, change: Decimal, time_ms: u64) {
        if change.is_zero() {
            return;
        }
        self.legs
            .entry(pair)
            .or_default()
            .by_coin
            .entry(coin.to_string())
            .or_default()
            .add(time_ms, change);
    }

    /// The pair left the desk: payments settled from `time_ms` on are not its any more, whatever
    /// its legs still held.
    pub fn release_pair(&mut self, pair: u32, time_ms: u64) {
        // also for a pair without a fill so far: one may still be on its way
        self.legs
            .entry(pair)
            .or_default()
            .released_ms
            .get_or_insert(time_ms);
    }

    /// Pairs with a leg the ledger still follows.
    pub fn followed_pairs(&self) -> Vec<u32> {
        self.legs
            .iter()
            .filter(|(_, legs)| legs.released_ms.is_none())
            .map(|(pair, _)| *pair)
            .collect()
    }

    /// The signed size of a pair's leg when a payment at `time_ms` was settled.
    pub fn leg_at(&self, pair: u32, coin: &str, time_ms: u64) -> Decimal {
        self.legs
            .get(&pair)
            .map(|legs| legs.size_at(coin, time_ms))
            .unwrap_or_default()
    }

    /// Splits every waiting payment the fill stream has passed (`watermark_ms`: every fill up to
    /// this exchange time has been delivered), oldest first.
    pub fn settle(&mut self, watermark_ms: u64) -> Vec<BookedFunding> {
        let mut booked = Vec::new();
        while let Some(entry) = self.pending.first_entry() {
            if entry.key().0 > watermark_ms {
                break;
            }
            let payment = entry.remove();
            let mut claims: Vec<(u32, Decimal)> = self
                .legs
                .iter()
                .filter_map(|(pair, legs)| {
                    let size = legs.size_at(&payment.coin, payment.time);
                    (!size.is_zero()).then_some((*pair, size))
                })
                .collect();
            claims.sort_by_key(|(pair, _)| *pair);
            let shares = attribute(&payment, &claims);
            booked.push(BookedFunding { payment, shares });
        }
        booked
    }

    /// Payments settled before `floor_ms` are no longer told apart: the host has read every one
    /// of them. Waiting payments are never dropped by this.
    pub fn raise_floor(&mut self, floor_ms: u64) {
        let floor_ms = match self.oldest_pending_ms() {
            Some(oldest) => floor_ms.min(oldest),
            None => floor_ms,
        };
        if floor_ms <= self.floor_ms {
            return;
        }
        self.floor_ms = floor_ms;
        self.seen = self.seen.split_off(&(floor_ms, String::new()));
        self.legs.retain(|_, legs| {
            for leg in legs.by_coin.values_mut() {
                leg.fold_before(floor_ms);
            }
            legs.released_ms.is_none_or(|released| released > floor_ms)
        });
        let tracks = &self.tracks;
        self.recent.retain(|coin, payments| {
            let keep_from = match tracks.get(coin) {
                Some(track) => track.anchor_ms.saturating_add(1),
                None => floor_ms.saturating_sub(RECENT_KEEP_MS),
            };
            payments.retain(|(time, _)| *time >= keep_from);
            !payments.is_empty()
        });
    }

    /// A fill of the account on `coin`: if the position was closed and opened again, the
    /// exchange counts `sinceOpen` from the new opening.
    pub fn position_changed(&mut self, coin: &str) {
        if let Some(track) = self.tracks.get_mut(coin) {
            track.position_changed = true;
        }
    }

    /// The cross-check goes on only for coins `open` accepts: a closed position has no total.
    pub fn retain_tracks(&mut self, open: impl Fn(&str) -> bool) {
        self.tracks.retain(|coin, _| open(coin));
    }

    /// A read of `userFunding` asked for by [`CrossCheck::Reread`] ended. `complete`: it
    /// returned every payment up to now; otherwise it is asked for again.
    pub fn reread_done(&mut self, complete: bool) {
        for track in self.tracks.values_mut() {
            if track.reread == Reread::Asked {
                track.reread = if complete { Reread::Done } else { Reread::No };
            }
        }
    }

    /// Compares the payments booked for `coin` with the account state: `received_since_open` is
    /// minus `cumFunding.sinceOpen`, `state_ms` the exchange's time of that state, `now_ms` the
    /// host's clock.
    pub fn cross_check(
        &mut self,
        coin: &str,
        received_since_open: Decimal,
        state_ms: u64,
        now_ms: u64,
    ) -> CrossCheck {
        let Some(track) = self.tracks.get(coin).cloned() else {
            self.tracks.insert(
                coin.to_string(),
                Track::starting_at(state_ms, received_since_open),
            );
            return CrossCheck::Agrees;
        };
        if state_ms < track.anchor_ms {
            return CrossCheck::Agrees; // an answer overtaken by a newer one
        }
        if self.agrees(coin, &track, state_ms, received_since_open) {
            self.restart_track(coin, state_ms, received_since_open);
            return CrossCheck::Agrees;
        }
        let (seen_ms, differs_state_ms, differs_received) =
            track
                .differs
                .unwrap_or((now_ms, state_ms, received_since_open));
        let outcome = match track.reread {
            _ if now_ms.saturating_sub(seen_ms) < CROSS_CHECK_GRACE_MS => CrossCheck::Waiting,
            Reread::No => CrossCheck::Reread {
                from_ms: track.anchor_ms,
            },
            Reread::Asked => CrossCheck::Waiting,
            Reread::Done => {
                if self.agrees(coin, &track, differs_state_ms, differs_received) {
                    // The re-read explained the state it was asked for; this newer one differs
                    // for a reason of its own (a payment settled since): a new round, counted
                    // from the state that now agrees.
                    self.restart_track(coin, differs_state_ms, differs_received);
                    if let Some(next) = self.tracks.get_mut(coin) {
                        // a fill seen meanwhile may have come after that state
                        next.position_changed = track.position_changed;
                    }
                    return self.cross_check(coin, received_since_open, state_ms, now_ms);
                }
                let booked = self.booked_between(coin, track.anchor_ms, differs_state_ms);
                self.restart_track(coin, state_ms, received_since_open);
                return CrossCheck::Differs {
                    booked,
                    exchange: differs_received - track.base,
                    position_changed: track.position_changed,
                };
            }
        };
        if let Some(track) = self.tracks.get_mut(coin) {
            track.differs = Some((seen_ms, differs_state_ms, differs_received));
            if matches!(outcome, CrossCheck::Reread { .. }) {
                track.reread = Reread::Asked;
            }
        }
        outcome
    }

    /// Payments accepted for `coin` and settled in `(after_ms, until_ms]`.
    fn booked_between(&self, coin: &str, after_ms: u64, until_ms: u64) -> Decimal {
        self.recent
            .get(coin)
            .into_iter()
            .flatten()
            .filter(|(time, _)| *time > after_ms && *time <= until_ms)
            .map(|(_, usdc)| *usdc)
            .sum()
    }

    fn agrees(&self, coin: &str, track: &Track, state_ms: u64, received: Decimal) -> bool {
        let booked = self.booked_between(coin, track.anchor_ms, state_ms);
        (booked - (received - track.base)).abs() <= cross_check_tolerance()
    }

    /// Both sides agree as of `state_ms` (or the difference was reported): the comparison goes
    /// on from there.
    fn restart_track(&mut self, coin: &str, state_ms: u64, received: Decimal) {
        self.tracks
            .insert(coin.to_string(), Track::starting_at(state_ms, received));
        if let Some(payments) = self.recent.get_mut(coin) {
            payments.retain(|(time, _)| *time > state_ms);
        }
    }
}

#[cfg(test)]
#[path = "funding_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "funding_fuzz.rs"]
mod fuzz;

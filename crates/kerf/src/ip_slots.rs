// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the desks of one process use of what Hyperliquid allows one IP address, so that a feature
//! that wants a share of it (Top traders' live fills) can tell what is left, and the desks never
//! have to ask it.
//!
//! The exchange's limits per IP address ("Rate limits and user limits"): 10 WebSocket
//! connections, 30 new connections a minute, 1,000 subscriptions, and "Maximum of 10 unique users
//! across user-specific websocket subscriptions". The desks' own part, counted here:
//!
//! * a desk holds [`WS_PER_DESK`](crate::desks::WS_PER_DESK) connections for as long as it runs,
//!   and at most [`MAX_DESKS`](crate::desks::MAX_DESKS) run at once: 9 of the 10, one left for
//!   `kerf record` or another tool;
//! * a desk subscribes `orderUpdates` and `userFills` (and, live, `userFundings`) for its one
//!   account: one unique user. Two desks of the same account are one user. A copied leader and
//!   its followers are desks like the others.
//!
//! The ledger is per exchange endpoint: the limits belong to the host, and a mock exchange in a
//! test is a host of its own. A desk joins when its core is made and leaves when the core is gone
//! (the [`DeskSlot`] it holds is dropped), always before its own streams are asked for and after
//! they are given up, so the count never lags in the wrong direction.

use crate::desks::{WS_BUDGET, WS_PER_DESK};
use hl_core::signing::Address;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// What the desks of the process use now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Share {
    /// desks running (each holds [`WS_PER_DESK`] connections)
    pub desks: usize,
    /// unique accounts the desks follow over user streams
    pub desk_users: usize,
    /// connections held: the desks' and those claimed by features
    pub connections: usize,
}

#[derive(Default)]
struct Inner {
    next: u64,
    desks: Vec<(u64, Option<Address>)>,
    /// owners of one extra connection each (Top traders' watch connection)
    claims: Vec<u64>,
}

/// The ledger of one exchange endpoint.
#[derive(Default)]
pub struct Ledger {
    inner: Mutex<Inner>,
}

impl Ledger {
    pub fn new() -> Arc<Ledger> {
        Arc::new(Ledger::default())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A desk starts: it holds its connections and, with an account, one user, until the slot is
    /// dropped.
    pub fn join(self: &Arc<Self>, user: Option<Address>) -> DeskSlot {
        let mut inner = self.lock();
        inner.next += 1;
        let id = inner.next;
        inner.desks.push((id, user));
        DeskSlot {
            ledger: self.clone(),
            id,
        }
    }

    pub fn share(&self) -> Share {
        let inner = self.lock();
        let mut users: Vec<Address> = inner.desks.iter().filter_map(|(_, u)| *u).collect();
        users.sort();
        users.dedup();
        Share {
            desks: inner.desks.len(),
            desk_users: users.len(),
            connections: inner.desks.len() * WS_PER_DESK + inner.claims.len(),
        }
    }

    /// One more connection for `owner` (it keeps the claim until it releases it or is dropped):
    /// `false` when the desks and the claims already hold [`WS_BUDGET`] of the exchange's ten, or
    /// there is no desk to hold it for.
    pub fn claim_connection(&self, owner: u64) -> bool {
        let mut inner = self.lock();
        if inner.claims.contains(&owner) {
            return true;
        }
        if inner.desks.len() * WS_PER_DESK + inner.claims.len() + 1 > WS_BUDGET {
            return false;
        }
        inner.claims.push(owner);
        true
    }

    pub fn release_connection(&self, owner: u64) {
        self.lock().claims.retain(|c| *c != owner);
    }
}

/// A desk's place in the ledger; dropped with the desk's core.
pub struct DeskSlot {
    ledger: Arc<Ledger>,
    id: u64,
}

impl DeskSlot {
    /// The desk, as the ledger names it (what a claim is made by).
    pub fn id(&self) -> u64 {
        self.id
    }
}

impl Drop for DeskSlot {
    fn drop(&mut self) {
        let mut inner = self.ledger.lock();
        inner.desks.retain(|(id, _)| *id != self.id);
        inner.claims.retain(|c| *c != self.id);
    }
}

/// The ledger of the exchange at `endpoint` (its WebSocket URL), shared by every desk of the
/// process that talks to it.
pub fn ledger_for(endpoint: &str) -> Arc<Ledger> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<Ledger>>>> = OnceLock::new();
    REGISTRY
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(endpoint.to_string())
        .or_default()
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desks::MAX_DESKS;

    fn user(n: u8) -> Option<Address> {
        let mut bytes = [0u8; 20];
        bytes[19] = n;
        Some(Address(bytes))
    }

    #[test]
    fn desks_are_counted_by_their_accounts_and_leave_with_their_slot() {
        let ledger = Ledger::new();
        assert_eq!(ledger.share(), Share::default());
        let a = ledger.join(user(1));
        let b = ledger.join(user(2));
        // a restart of a desk's core overlaps with the core it replaces: one account, one user
        let b_again = ledger.join(user(2));
        let none = ledger.join(None);
        assert_eq!(
            ledger.share(),
            Share {
                desks: 4,
                desk_users: 2,
                connections: 4 * WS_PER_DESK
            }
        );
        drop(b);
        drop(none);
        assert_eq!(
            ledger.share().desk_users,
            2,
            "the second core of that account is still there"
        );
        drop(b_again);
        assert_eq!(ledger.share().desk_users, 1);
        drop(a);
        assert_eq!(ledger.share(), Share::default());
    }

    /// The extra connection has to fit in the nine the desks may use, not the tenth that is left
    /// for another tool.
    #[test]
    fn a_feature_gets_a_connection_only_while_the_nine_hold_it() {
        assert_eq!((WS_PER_DESK, WS_BUDGET, MAX_DESKS), (3, 9, 3));
        let ledger = Ledger::new();
        let one = ledger.join(user(1));
        let two = ledger.join(user(2));
        assert!(ledger.claim_connection(one.id()), "6 + 1 of 9");
        assert!(
            ledger.claim_connection(one.id()),
            "a claim made is made once"
        );
        assert_eq!(ledger.share().connections, 7);
        let three = ledger.join(user(3));
        assert_eq!(
            ledger.share().connections,
            10,
            "three desks and the claim: the tenth"
        );
        assert!(
            !ledger.claim_connection(two.id()),
            "a second claim would be the tenth"
        );
        ledger.release_connection(one.id());
        assert_eq!(ledger.share().connections, 9);
        assert!(
            !ledger.claim_connection(two.id()),
            "three desks hold the nine: there is none to spare for a feature"
        );
        // a desk stops: the room is there again, and the slot of a desk takes its claim with it
        drop(three);
        assert!(ledger.claim_connection(two.id()));
        assert_eq!(ledger.share().connections, 7);
        drop(two);
        assert_eq!(ledger.share().connections, 3);
        drop(one);
    }

    #[test]
    fn the_ledger_of_an_endpoint_is_shared_and_another_endpoint_has_its_own() {
        let a = ledger_for("ws://127.0.0.1:1/ws");
        let again = ledger_for("ws://127.0.0.1:1/ws");
        let other = ledger_for("ws://127.0.0.1:2/ws");
        let slot = a.join(user(7));
        assert_eq!(again.share().desks, 1);
        assert_eq!(other.share().desks, 0);
        drop(slot);
        assert_eq!(again.share().desks, 0);
    }
}

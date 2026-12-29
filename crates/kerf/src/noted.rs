// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A collection that remembers which of its keys came or went since somebody last asked. The desk's lists of resting
//! orders are such: what is counted from them for every order of a bot is brought up to date by what changed, and not by
//! a walk over everything that rests (a hundred bots with thousands of orders at rest).

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::Hash;
use std::ops::Deref;

/// Past this many the reader starts over from the whole collection: nobody may be reading at all.
const KEPT: usize = 16_384;

/// What changed. `whole`: the collection is another one, or too much changed to be told key by key.
#[derive(Debug)]
pub(crate) struct Changed<K> {
    pub(crate) whole: bool,
    pub(crate) keys: Vec<K>,
}

#[derive(Debug)]
pub(crate) struct Noted<M, K> {
    all: M,
    changed: RefCell<Changed<K>>,
}

pub(crate) type NotedList<T> = Noted<BTreeMap<u64, T>, u64>;
pub(crate) type NotedMap<K, V> = Noted<HashMap<K, V>, K>;
pub(crate) type NotedSet<K> = Noted<HashSet<K>, K>;

impl<M, K> From<M> for Noted<M, K> {
    fn from(all: M) -> Self {
        Noted {
            all,
            changed: RefCell::new(Changed {
                whole: true,
                keys: Vec::new(),
            }),
        }
    }
}

impl<M: Default, K> Default for Noted<M, K> {
    fn default() -> Self {
        M::default().into()
    }
}

impl<M: FromIterator<T>, K, T> FromIterator<T> for Noted<M, K> {
    fn from_iter<I: IntoIterator<Item = T>>(items: I) -> Self {
        items.into_iter().collect::<M>().into()
    }
}

impl<M: IntoIterator, K> IntoIterator for Noted<M, K> {
    type Item = M::Item;
    type IntoIter = M::IntoIter;
    fn into_iter(self) -> Self::IntoIter {
        self.all.into_iter()
    }
}

/// Reading is the collection's own; there is no `DerefMut`, so nothing changes unnoted.
impl<M, K> Deref for Noted<M, K> {
    type Target = M;
    fn deref(&self) -> &M {
        &self.all
    }
}

impl<M, K> Noted<M, K> {
    /// What changed since this was last asked.
    pub(crate) fn changed(&self) -> Changed<K> {
        let nothing = Changed {
            whole: false,
            keys: Vec::new(),
        };
        self.changed.replace(nothing)
    }

    fn note(&mut self, key: K) {
        let changed = self.changed.get_mut();
        if changed.whole {
            return;
        }
        if changed.keys.len() >= KEPT {
            (changed.whole, changed.keys) = (true, Vec::new());
        } else {
            changed.keys.push(key);
        }
    }
}

impl<T> NotedList<T> {
    pub(crate) fn insert(&mut self, key: u64, value: T) -> Option<T> {
        self.note(key);
        self.all.insert(key, value)
    }

    pub(crate) fn remove(&mut self, key: &u64) -> Option<T> {
        let gone = self.all.remove(key);
        if gone.is_some() {
            self.note(*key);
        }
        gone
    }

    /// For what changes of an order while it rests (its size, its place in the queue): that is not noted.
    pub(crate) fn get_mut(&mut self, key: &u64) -> Option<&mut T> {
        self.all.get_mut(key)
    }

    #[cfg(test)]
    pub(crate) fn clear(&mut self) {
        *self = Self::default();
    }
}

impl<K: Hash + Eq + Copy, V> NotedMap<K, V> {
    pub(crate) fn insert(&mut self, key: K, value: V) -> Option<V> {
        self.note(key);
        self.all.insert(key, value)
    }

    pub(crate) fn remove(&mut self, key: &K) -> Option<V> {
        let gone = self.all.remove(key);
        if gone.is_some() {
            self.note(*key);
        }
        gone
    }
}

impl<K: Hash + Eq + Copy> NotedSet<K> {
    pub(crate) fn insert(&mut self, key: K) -> bool {
        self.note(key);
        self.all.insert(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_changed_is_told_once_and_a_new_collection_is_told_whole() {
        let mut list: NotedList<u8> = [(1, 1), (2, 2)].into_iter().collect();
        assert!(list.changed().whole, "nobody has read it yet");
        list.insert(3, 3);
        list.remove(&1);
        list.remove(&9);
        if let Some(two) = list.get_mut(&2) {
            *two = 7;
        }
        let changed = list.changed();
        assert_eq!((changed.whole, changed.keys), (false, vec![3, 1]));
        let again = list.changed();
        assert!(!again.whole && again.keys.is_empty());
        for key in 0..=KEPT as u64 {
            list.insert(key, 0);
        }
        let many = list.changed();
        assert!(many.whole && many.keys.is_empty());
        let _ = std::mem::take(&mut list);
        assert!(list.changed().whole);
    }
}

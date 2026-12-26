// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Standing instructions: what the desk has been told to keep doing and the exchange knows
//! nothing about - the settings of a trailing stop, an entry waiting for its level.
//!
//! One JSON file per network, mode and account next to the config, e.g.
//! `kerf-standing-mainnet-0x….json`. It holds named sections, each owned by one part of the desk,
//! and is replaced atomically on every change, so a crash leaves the old file or the new one. A
//! start reads it once. A file that does not parse, or that a newer KERF wrote, is moved aside as
//! `<name>.bad` and the desk starts with nothing standing: an instruction nobody can read must
//! not act.
//!
//! A section that changes with every fill ([`StandingStore::set_together`]) is written by a thread
//! of its own: a write waits for the disk, 4 to 60 ms on a laptop. The states go to the file in the
//! order they were made; of those that wait only the newest is written, and the last one is on the
//! disk before the store is gone.
//!
//! On disk: `{ "schema_version": 1, "sections": { … } }`. Version 0 was the sections alone.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::Duration;

/// The section of [`StandingStore::unused_tag`].
const TAGS: &str = "order_tags";
/// Of the 255 tags, so many of the newest are not drawn again.
const TAGS_KEPT: usize = 200;

/// A standing file is a few kilobytes. One beyond this is not ours.
const MAX_BYTES: u64 = 4 * 1024 * 1024;

/// `kerf-standing-<network>-<account>.json` in `dir`, with `paper-` before the account in paper
/// mode: the same naming as the journal, so one account's instructions never reach another's.
pub fn standing_file(dir: &Path, network: &str, paper: bool, account: Option<&str>) -> PathBuf {
    crate::journal::desk_file(dir, "standing", "json", network, paper, account)
}

#[derive(Debug, Default)]
pub struct StandingStore {
    /// `None`: nothing is read or written (tests, a desk without a config folder)
    path: Option<PathBuf>,
    sections: BTreeMap<String, Value>,
    /// why the last read or write did not work, until one does (a write of the writer's own thread
    /// says it in the log)
    problem: Option<String>,
    /// from the first [`StandingStore::set_together`] on every write goes through it
    writer: Option<Writer>,
    /// every state that was given to the file, for the tests that stop KERF at any of them
    #[cfg(test)]
    states: Option<Vec<BTreeMap<String, Value>>>,
}

/// How soon a write that did not work is tried again.
const AGAIN: Duration = Duration::from_secs(1);

/// The thread that writes the file while the desk trades.
#[derive(Debug)]
struct Writer {
    shared: Arc<(Mutex<Queue>, Condvar)>,
    thread: Option<JoinHandle<()>>,
}

#[derive(Debug, Default)]
struct Queue {
    /// the newest state that is not in the file
    next: Option<Vec<u8>>,
    /// how many states were given, and the number of the newest one that was tried
    given: u64,
    tried: u64,
    /// why the last try did not work
    error: Option<String>,
    stop: bool,
    #[cfg(test)]
    hold: bool,
}

impl Queue {
    fn waits(&self) -> bool {
        #[cfg(test)]
        if self.hold {
            return true;
        }
        self.next.is_none() && !self.stop
    }

    /// A try at the state `number` is over. With nothing newer waiting it was the newest state, also by the number
    /// [`Writer::newest`] gave it meanwhile: whoever waits for that number would wait for ever.
    fn over(&mut self, number: u64, error: Option<String>) {
        self.tried = if self.next.is_none() {
            self.given
        } else {
            number
        };
        self.error = error;
    }
}

fn lock(mutex: &Mutex<Queue>) -> MutexGuard<'_, Queue> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Writer {
    fn start(path: PathBuf) -> std::io::Result<Self> {
        let shared = Arc::new((Mutex::new(Queue::default()), Condvar::new()));
        let theirs = shared.clone();
        let thread = std::thread::Builder::new()
            .name("standing-file".into())
            .spawn(move || write_states(&path, &theirs))?;
        Ok(Writer {
            shared,
            thread: Some(thread),
        })
    }

    /// Hands the newest state over; its number.
    fn give(&self, bytes: Vec<u8>) -> u64 {
        let (queue, news) = &*self.shared;
        let mut queue = lock(queue);
        queue.next = Some(bytes);
        queue.given += 1;
        news.notify_all();
        queue.given
    }

    /// Waits until the state `number`, or a newer one, was written, or could not be.
    fn wait(&self, number: u64) -> Result<(), String> {
        let (queue, news) = &*self.shared;
        let mut queue = lock(queue);
        while queue.tried < number {
            queue = news.wait(queue).unwrap_or_else(|e| e.into_inner());
        }
        queue.error.clone().map_or(Ok(()), Err)
    }

    /// The number of the newest state; one that could not be written is tried again now.
    fn newest(&self) -> u64 {
        let (queue, news) = &*self.shared;
        let mut queue = lock(queue);
        if queue.error.is_some() && queue.tried == queue.given {
            queue.given += 1;
            news.notify_all();
        }
        queue.given
    }
}

impl Drop for Writer {
    /// The desk is done with the file (quit, a switch): what waits is written first.
    fn drop(&mut self) {
        let (queue, news) = &*self.shared;
        lock(queue).stop = true;
        news.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn write_states(path: &Path, shared: &(Mutex<Queue>, Condvar)) {
    let (mutex, news) = shared;
    let mut last_try = false;
    loop {
        let mut queue = lock(mutex);
        while queue.waits() {
            queue = news.wait(queue).unwrap_or_else(|e| e.into_inner());
        }
        let Some(bytes) = queue.next.take() else {
            return;
        };
        let number = queue.given;
        drop(queue);
        let error = crate::config::write_atomically(path, &bytes, false)
            .err()
            .map(|error| format!("cannot write {}: {error}", path.display()));
        let mut queue = lock(mutex);
        let is_new = error.is_some() && queue.error.is_none();
        queue.over(number, error);
        news.notify_all();
        if queue.error.is_none() {
            continue;
        }
        if let Some(error) = queue.error.as_ref().filter(|_| is_new) {
            tracing::warn!("{error}. It is tried again every second.");
        }
        if queue.next.is_none() {
            queue.next = Some(bytes);
        }
        if queue.stop {
            if std::mem::replace(&mut last_try, true) {
                return;
            }
        } else if queue.given == number {
            drop(news.wait_timeout(queue, AGAIN));
        }
    }
}

#[allow(dead_code)]
impl StandingStore {
    /// A store that lives as long as the process and touches no file.
    pub fn in_memory() -> Self {
        StandingStore::default()
    }

    /// Reads `path` if it exists. A missing file is an empty store; an unreadable or damaged one
    /// is an empty store with [`StandingStore::problem`] set.
    pub fn open(path: PathBuf) -> Self {
        let mut store = StandingStore {
            path: Some(path.clone()),
            ..StandingStore::default()
        };
        match read_sections(&path) {
            Ok(sections) => store.sections = sections,
            Err(Unreadable::Missing) => {}
            Err(Unreadable::Io(error)) => {
                store.problem = Some(format!(
                    "cannot read {}: {error}. Nothing standing was restored.",
                    path.display()
                ));
            }
            Err(Unreadable::Damaged(why)) => {
                let aside = crate::schema::set_aside(&path);
                store.problem = Some(format!(
                    "{} is damaged ({why}) and was {}. Nothing standing was restored.",
                    path.display(),
                    match aside {
                        Some(to) => format!("moved to {}", to.display()),
                        None => "left where it is".to_string(),
                    }
                ));
            }
            Err(Unreadable::Newer(found)) => {
                let aside = crate::schema::set_aside(&path);
                store.problem = Some(format!(
                    "{} was written by a newer KERF (standing schema {found}; this version knows {}) and was {}. Nothing standing was restored.",
                    path.display(),
                    crate::schema::STANDING,
                    match aside {
                        Some(to) => format!("moved to {}", to.display()),
                        None => "left where it is".to_string(),
                    }
                ));
            }
        }
        store
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Why standing instructions were not restored or could not be saved.
    pub fn problem(&self) -> Option<&str> {
        self.problem.as_deref()
    }

    /// The section as `T`. A section written by a version whose format this one cannot read is
    /// `None`: it stays in the file until the owner of the section writes it again.
    pub fn get<T: DeserializeOwned>(&self, section: &str) -> Option<T> {
        let value = self.sections.get(section)?;
        serde_json::from_value(value.clone()).ok()
    }

    /// Stores the section and saves the file. Nothing is written when the value is the one
    /// already stored, so a caller may set its section on every change of state without counting.
    pub fn set<T: Serialize>(&mut self, section: &str, value: &T) -> Result<(), String> {
        let value = serde_json::to_value(value).map_err(|error| error.to_string())?;
        if self.sections.get(section) == Some(&value) {
            return Ok(());
        }
        self.sections.insert(section.to_string(), value);
        self.save()
    }

    /// Stores the sections as one state of the file (`Null` drops one): whatever stops KERF, the
    /// next start finds all of them as they were here, or none. It does not wait for the disk.
    pub fn set_together(&mut self, sections: Vec<(&str, Value)>) -> Result<(), String> {
        let mut changed = false;
        for (section, value) in sections {
            if value.is_null() {
                changed |= self.sections.remove(section).is_some();
            } else if self.sections.get(section) != Some(&value) {
                self.sections.insert(section.to_string(), value);
                changed = true;
            }
        }
        if !changed {
            return Ok(());
        }
        if self.writer.is_none() {
            self.writer = self.path.clone().and_then(|path| Writer::start(path).ok());
        }
        if self.writer.is_none() {
            // no file, or no thread to be had: written here
            return self.save();
        }
        let bytes = self.state()?;
        if let Some(writer) = &self.writer {
            writer.give(bytes);
        }
        Ok(())
    }

    /// Waits until what was stored together is in the file, or was refused once more: before another
    /// core reads it.
    pub fn flush(&mut self) -> Result<(), String> {
        let Some(writer) = &self.writer else {
            return Ok(());
        };
        writer.wait(writer.newest())
    }

    /// The tag of a start's client order ids: the first one drawn that none of the last [`TAGS_KEPT`] starts of this
    /// account had, remembered for the starts after it. Numbers of tasks, stops and bots' orders begin again with every
    /// start, and the tag alone tells an order the exchange still holds from a new one. Drawn at random it was the tag
    /// of the start before once in 255 times: a new order could then have the client id of a resting one, its answer
    /// went to the old order, and a stop the person had moved stayed on the exchange at its old level.
    pub fn unused_tag(&mut self, mut draw: impl FnMut() -> u8) -> u8 {
        let mut had: Vec<u8> = self.get(TAGS).unwrap_or_default();
        let mut tag = draw();
        for _ in 0..255 {
            if !had.contains(&tag) {
                break;
            }
            tag = draw();
        }
        had.push(tag);
        had.drain(..had.len().saturating_sub(TAGS_KEPT));
        if let Err(error) = self.set(TAGS, &had) {
            tracing::warn!("the tag of this start could not be remembered: {error}");
        }
        tag
    }

    /// Drops the section and saves the file.
    pub fn clear(&mut self, section: &str) -> Result<(), String> {
        if self.sections.remove(section).is_none() {
            return Ok(());
        }
        self.save()
    }

    /// The whole file as it is to be now.
    fn state(&mut self) -> Result<Vec<u8>, String> {
        #[cfg(test)]
        if let Some(states) = &mut self.states {
            states.push(self.sections.clone());
        }
        let file = serde_json::json!({
            "schema_version": crate::schema::STANDING,
            "sections": self.sections,
        });
        serde_json::to_vec_pretty(&file).map_err(|error| error.to_string())
    }

    /// Every state of the file from here on is kept beside it.
    #[cfg(test)]
    pub fn keep_states(&mut self) {
        self.states = Some(Vec::new());
    }

    #[cfg(test)]
    pub fn states(&self) -> &[BTreeMap<String, Value>] {
        self.states.as_deref().unwrap_or_default()
    }

    /// A store as a start reads it from a file with these sections.
    #[cfg(test)]
    pub fn of_state(sections: &BTreeMap<String, Value>) -> Self {
        StandingStore {
            sections: sections.clone(),
            ..StandingStore::default()
        }
    }

    fn save(&mut self) -> Result<(), String> {
        let bytes = self.state();
        let Some(path) = self.path.clone() else {
            return Ok(());
        };
        let result = bytes.and_then(|bytes| match &self.writer {
            // after the states that wait for the writer, never beside them
            Some(writer) => writer.wait(writer.give(bytes)),
            None => crate::config::write_atomically(&path, &bytes, false)
                .map_err(|error| format!("cannot write {}: {error}", path.display())),
        });
        self.problem = result.as_ref().err().cloned();
        result
    }
}

enum Unreadable {
    Missing,
    Io(std::io::Error),
    Damaged(String),
    /// written by a newer KERF: its schema version
    Newer(u32),
}

fn read_sections(path: &Path) -> Result<BTreeMap<String, Value>, Unreadable> {
    let size = match std::fs::metadata(path) {
        Ok(meta) => meta.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(Unreadable::Missing)
        }
        Err(error) => return Err(Unreadable::Io(error)),
    };
    if size > MAX_BYTES {
        return Err(Unreadable::Damaged(format!("{size} bytes")));
    }
    let bytes = std::fs::read(path).map_err(Unreadable::Io)?;
    let mut file: BTreeMap<String, Value> =
        serde_json::from_slice(&bytes).map_err(|error| Unreadable::Damaged(error.to_string()))?;
    // version 0: the sections alone, without the version and the wrapper
    let Some(version) = file.get("schema_version").cloned() else {
        return Ok(file);
    };
    let version = version
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| Unreadable::Damaged(format!("schema_version {version}")))?;
    if let crate::schema::Version::Newer(found) =
        crate::schema::compare(version, crate::schema::STANDING)
    {
        return Err(Unreadable::Newer(found));
    }
    match file.remove("sections") {
        Some(Value::Object(sections)) => Ok(sections.into_iter().collect()),
        Some(other) => Err(Unreadable::Damaged(format!("sections are {other}"))),
        None => Ok(BTreeMap::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    struct Trail {
        coin: String,
        distance_bps: f64,
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-standing-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn trail(coin: &str) -> Trail {
        Trail {
            coin: coin.to_string(),
            distance_bps: 35.0,
        }
    }

    fn hold(store: &StandingStore, on: bool) {
        let (queue, news) = &*store.writer.as_ref().expect("a writer").shared;
        lock(queue).hold = on;
        news.notify_all();
    }

    /// A state that could not be written is being tried again when a switch asks for it: the switch waits for that
    /// try, not for one after it that never comes.
    #[test]
    fn a_state_asked_for_while_it_is_tried_again_is_waited_for_once() {
        for error in [None, Some("no room".to_string())] {
            // its first try did not work, and the second is on its way: the state is out of the queue
            let queue = Queue {
                given: 1,
                tried: 1,
                error: Some("no room".into()),
                ..Queue::default()
            };
            let writer = Writer {
                shared: Arc::new((Mutex::new(queue), Condvar::new())),
                thread: None,
            };
            let asked = writer.newest();
            lock(&writer.shared.0).over(1, error.clone());
            assert!(lock(&writer.shared.0).tried >= asked, "{error:?}");
            assert_eq!(writer.wait(asked).is_ok(), error.is_none());
            // a newer state that waits is not the one that was tried
            let next = writer.give(vec![1]);
            lock(&writer.shared.0).over(asked, None);
            assert!(lock(&writer.shared.0).tried < next);
        }
    }

    fn numbers(n: u64) -> Vec<(&'static str, Value)> {
        vec![("size", n.into()), ("fills", vec![n; 3].into())]
    }

    /// Sections stored together do not wait for the disk; they go to the file in their order and
    /// as one, a section stored alone goes after them, and the last state is there when the store
    /// is gone.
    #[test]
    fn sections_stored_together_do_not_wait_for_the_disk() {
        let dir = temp_dir("together");
        let path = dir.join("kerf-standing.json");
        let read = || StandingStore::open(path.clone());
        let mut store = read();
        store.set_together(numbers(1)).unwrap();
        // (alone: it waits for the disk, and what was before it is there too)
        store.set("trail", &trail("BTC")).unwrap();
        assert_eq!(read().get::<u64>("size"), Some(1));
        assert_eq!(read().get("trail"), Some(trail("BTC")));

        hold(&store, true);
        for n in 2..=500 {
            store.set_together(numbers(n)).unwrap();
        }
        assert_eq!(store.get::<u64>("size"), Some(500));
        assert_eq!(
            read().get::<u64>("size"),
            Some(1),
            "the disk is not waited for"
        );
        hold(&store, false);

        // read while it is written: the two sections are of one state, never older than before
        let mut seen = 1;
        for n in 501..=700 {
            store.set_together(numbers(n)).unwrap();
            let now = read();
            let size: u64 = now.get("size").unwrap();
            assert_eq!(now.get::<Vec<u64>>("fills"), Some(vec![size; 3]));
            assert!(size >= seen && size <= n, "{size} after {seen}, at {n}");
            seen = size;
        }
        store
            .set_together(vec![("size", 701.into()), ("fills", Value::Null)])
            .unwrap();
        drop(store);
        let last = read();
        assert_eq!(last.get::<u64>("size"), Some(701), "the last is written");
        assert_eq!(last.get::<Vec<u64>>("fills"), None, "dropped");
        assert_eq!(last.get("trail"), Some(trail("BTC")));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A state that could not be written is tried again, and is in the file once it can be.
    #[test]
    fn a_state_that_was_not_written_is_tried_again() {
        let dir = temp_dir("again");
        let folder = dir.join("gone");
        let path = folder.join("kerf-standing.json");
        let mut store = StandingStore::open(path.clone());
        store.set_together(numbers(1)).unwrap();
        // alone: the caller is told, and does not wait for ever
        assert!(store.set("trail", &trail("BTC")).is_err());
        assert!(store.problem().is_some());
        std::fs::create_dir_all(&folder).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(20);
        while !path.exists() && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        let read = StandingStore::open(path.clone());
        assert_eq!(read.get::<u64>("size"), Some(1));
        assert_eq!(read.get("trail"), Some(trail("BTC")));
        // no folder at the end: the store goes all the same
        std::fs::remove_dir_all(&dir).unwrap();
        store.set_together(numbers(2)).unwrap();
        assert!(store.flush().is_err(), "said, and not waited for");
        drop(store);
        assert!(!path.exists());
    }

    /// A start draws the tag an earlier start had: it takes another one, whatever number of starts lies between, as long
    /// as the file is there. (The orders of that start may still rest, and the numbers inside a start begin again.)
    #[test]
    fn the_tag_of_an_earlier_start_is_not_drawn_again() {
        let dir = temp_dir("tags");
        let path = dir.join("kerf-standing.json");
        // each start draws the same tag first, as a clock that is unlucky every time
        let mut had: Vec<u8> = Vec::new();
        for start in 0..600 {
            let mut next = 41u8;
            let tag = StandingStore::open(path.clone()).unused_tag(|| {
                next = next.checked_add(1).unwrap_or(1);
                next
            });
            assert_ne!(tag, 0, "0 is the tag of unit tests");
            let near = &had[had.len().saturating_sub(TAGS_KEPT)..];
            assert!(
                !near.contains(&tag),
                "start {start} has the tag {tag} again"
            );
            had.push(tag);
        }
        // a draw that knows one tag alone is not asked for ever
        assert_eq!(StandingStore::in_memory().unused_tag(|| 7), 7);
        let mut stuck = StandingStore::in_memory();
        assert_eq!((stuck.unused_tag(|| 7), stuck.unused_tag(|| 7)), (7, 7));
        // the other sections of the file stay as they are
        let mut store = StandingStore::open(path.clone());
        store.set("trails", &vec![trail("BTC")]).unwrap();
        store.unused_tag(|| 200);
        let read = StandingStore::open(path).get::<Vec<Trail>>("trails");
        assert_eq!(read, Some(vec![trail("BTC")]));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sections_survive_a_restart() {
        let dir = temp_dir("restart");
        let path = standing_file(&dir, "mainnet", false, None);
        let mut store = StandingStore::open(path.clone());
        assert!(store.problem().is_none());
        store.set("trails", &vec![trail("ETH")]).unwrap();
        store.set("entries", &vec![1u32, 2, 3]).unwrap();

        let reopened = StandingStore::open(path);
        assert_eq!(
            reopened.get::<Vec<Trail>>("trails"),
            Some(vec![trail("ETH")])
        );
        assert_eq!(reopened.get::<Vec<u32>>("entries"), Some(vec![1, 2, 3]));
        assert_eq!(reopened.get::<Vec<u32>>("nothing"), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unchanged_section_is_not_rewritten() {
        let dir = temp_dir("unchanged");
        let path = standing_file(&dir, "mainnet", true, None);
        let mut store = StandingStore::open(path.clone());
        store.set("trails", &vec![trail("BTC")]).unwrap();
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::remove_file(&path).unwrap();
        store.set("trails", &vec![trail("BTC")]).unwrap();
        assert!(!path.exists(), "the same value writes nothing");
        store.set("trails", &vec![trail("SOL")]).unwrap();
        assert!(std::fs::metadata(&path).unwrap().modified().unwrap() >= written);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn cleared_section_is_gone_after_restart() {
        let dir = temp_dir("clear");
        let path = standing_file(&dir, "testnet", false, None);
        let mut store = StandingStore::open(path.clone());
        store.set("trails", &vec![trail("ETH")]).unwrap();
        store.set("entries", &vec![7u32]).unwrap();
        store.clear("trails").unwrap();
        store.clear("never-set").unwrap();

        let reopened = StandingStore::open(path);
        assert_eq!(reopened.get::<Vec<Trail>>("trails"), None);
        assert_eq!(reopened.get::<Vec<u32>>("entries"), Some(vec![7]));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn damaged_file_is_set_aside() {
        let dir = temp_dir("damaged");
        let path = standing_file(&dir, "mainnet", false, None);
        std::fs::write(&path, b"{\"trails\": [{\"coin\": \"ETH\", \"dist").unwrap();

        let mut store = StandingStore::open(path.clone());
        let problem = store.problem().expect("the damage is reported").to_string();
        assert!(problem.contains("damaged"), "{problem}");
        assert!(
            problem.contains("Nothing standing was restored"),
            "{problem}"
        );
        assert_eq!(store.get::<Vec<Trail>>("trails"), None);
        let mut aside = path.as_os_str().to_os_string();
        aside.push(".bad");
        assert!(Path::new(&aside).exists(), "the damaged file is kept");
        assert!(!path.exists());

        store.set("trails", &vec![trail("ETH")]).unwrap();
        assert!(store.problem().is_none(), "a good save clears the problem");
        assert_eq!(
            StandingStore::open(path).get::<Vec<Trail>>("trails"),
            Some(vec![trail("ETH")])
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The file carries its format's version; a file of version 0 (the sections alone) reads as
    /// before and is written back wrapped; a newer one is set aside, never interpreted.
    #[test]
    fn versioned_file_reads_old_and_refuses_newer() {
        let dir = temp_dir("schema");
        let path = standing_file(&dir, "mainnet", false, None);
        std::fs::write(
            &path,
            r#"{"trails": [{"coin": "ETH", "distance_bps": 35.0}]}"#,
        )
        .unwrap();
        let mut store = StandingStore::open(path.clone());
        assert!(store.problem().is_none());
        assert_eq!(store.get::<Vec<Trail>>("trails"), Some(vec![trail("ETH")]));
        store.set("entries", &vec![4u32]).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["schema_version"], crate::schema::STANDING);
        assert_eq!(written["sections"]["trails"][0]["coin"], "ETH");
        assert_eq!(
            StandingStore::open(path.clone()).get::<Vec<u32>>("entries"),
            Some(vec![4])
        );
        std::fs::write(
            &path,
            r#"{"schema_version": 9, "sections": {"trails": [{"coin": "ETH", "distance_bps": 35.0}]}}"#,
        )
        .unwrap();
        let store = StandingStore::open(path.clone());
        let problem = store.problem().unwrap();
        assert!(
            problem.contains("newer KERF") && problem.contains("schema 9"),
            "{problem}"
        );
        assert_eq!(
            store.get::<Vec<Trail>>("trails"),
            None,
            "nothing of it acts"
        );
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn section_of_another_shape_reads_as_none() {
        let mut store = StandingStore::in_memory();
        store.set("trails", &"not a list").unwrap();
        assert_eq!(store.get::<Vec<Trail>>("trails"), None);
        assert_eq!(
            store.get::<String>("trails"),
            Some("not a list".to_string())
        );
        assert!(store.path().is_none());
    }

    #[test]
    fn modes_and_accounts_have_their_own_files() {
        let dir = Path::new("desk");
        let account = "0x00000000000000000000000000000000000000Aa";
        let live = standing_file(dir, "mainnet", false, Some(account));
        let paper = standing_file(dir, "mainnet", true, Some(account));
        let other = standing_file(dir, "testnet", false, None);
        assert_eq!(
            live,
            dir.join("kerf-standing-mainnet-0x00000000000000000000000000000000000000aa.json")
        );
        assert_eq!(
            paper,
            dir.join("kerf-standing-mainnet-paper-0x00000000000000000000000000000000000000aa.json")
        );
        assert_eq!(other, dir.join("kerf-standing-testnet-noaccount.json"));
    }

    #[test]
    fn unwritable_path_reports_and_keeps_the_value() {
        let dir = temp_dir("unwritable");
        let path = dir.join("missing-folder").join("kerf-standing.json");
        let mut store = StandingStore::open(path);
        let error = store.set("trails", &vec![trail("ETH")]).unwrap_err();
        assert!(error.contains("cannot write"), "{error}");
        assert_eq!(store.problem(), Some(error.as_str()));
        assert_eq!(
            store.get::<Vec<Trail>>("trails"),
            Some(vec![trail("ETH")]),
            "the desk keeps working from memory"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}

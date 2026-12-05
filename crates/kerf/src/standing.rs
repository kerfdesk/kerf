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
//! On disk: `{ "schema_version": 1, "sections": { … } }`. Version 0 was the sections alone.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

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
    /// why the last read or write did not work, until one does
    problem: Option<String>,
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

    /// Drops the section and saves the file.
    pub fn clear(&mut self, section: &str) -> Result<(), String> {
        if self.sections.remove(section).is_none() {
            return Ok(());
        }
        self.save()
    }

    fn save(&mut self) -> Result<(), String> {
        let Some(path) = self.path.clone() else {
            return Ok(());
        };
        let file = serde_json::json!({
            "schema_version": crate::schema::STANDING,
            "sections": self.sections,
        });
        let result = serde_json::to_vec_pretty(&file)
            .map_err(|error| error.to_string())
            .and_then(|bytes| {
                crate::config::write_atomically(&path, &bytes, false)
                    .map_err(|error| format!("cannot write {}: {error}", path.display()))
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

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::journal::{Journal, JOURNAL_LIMIT};

/// One alert when the disk is full, none while it stays full, one when it is over; every record is in the journal.
#[test]
fn a_full_disk_is_said_once_and_no_trade_is_lost() {
    let (mut core, _rx, _ui) = offline_core(4);
    let dir = std::env::temp_dir().join(format!("kerf-core-disk-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("kerf-journal-test.jsonl");
    core.journal = Some(Journal::open(path.clone(), JOURNAL_LIMIT));
    let said = |core: &Core| -> Vec<(AlertLevel, String)> {
        core.alerts
            .iter()
            .map(|a| (a.level, a.message.clone()))
            .filter(|(_, m)| m.contains("disk") || m.contains("journal"))
            .collect()
    };
    let now = now_ms();
    core.disk_tick(now);
    assert!(said(&core).is_empty());

    crate::disk::leave_room(&dir, Some(30));
    for tid in 1..=3 {
        core.journal
            .as_mut()
            .unwrap()
            .append_markout(tid, 5, 1.0, 0.1);
        core.disk_tick(now + tid * 1_000);
    }
    let alerts = said(&core);
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert_eq!(alerts[0].0, AlertLevel::Critical);
    assert!(
        alerts[0]
            .1
            .starts_with("The disk is full: trades are not being recorded.")
            && alerts[0].1.contains("switch the mode or the account"),
        "{alerts:?}"
    );
    assert_eq!(core.journal_info().unwrap()["dropped"], 3);

    crate::disk::leave_room(&dir, None);
    // the journal looks at a file it could not write to once a second
    std::thread::sleep(std::time::Duration::from_millis(1_100));
    // in portions: a slow machine may need more than one
    for _ in 0..3 {
        core.disk_tick(now + 4_000);
    }
    assert_eq!(core.journal_info().unwrap()["dropped"], 0);
    assert_eq!(
        said(&core).len(),
        1,
        "not over yet: it may be full again at once"
    );
    core.disk_tick(now + 3_000 + OVER_AFTER_MS);
    core.disk_tick(now + 4_000 + OVER_AFTER_MS);
    let alerts = said(&core);
    assert_eq!(alerts.len(), 2, "{alerts:?}");
    assert_eq!(
        (alerts[1].0, alerts[1].1.as_str()),
        (
            AlertLevel::Info,
            "The trade journal is written again: the trades that waited are in it."
        )
    );
    assert_eq!(crate::journal::read(&path, JOURNAL_LIMIT).file.records, 3);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A journal that cannot be opened for a moment is no alert; one that stays shut is, with the reason.
#[test]
fn a_journal_shut_for_a_moment_is_not_an_alert() {
    let (mut core, _rx, _ui) = offline_core(4);
    let dir = std::env::temp_dir().join(format!("kerf-core-shut-{}", hl_core::random_hex(4)));
    // its folder is not there
    core.journal = Some(Journal::open(
        dir.join("kerf-journal-test.jsonl"),
        JOURNAL_LIMIT,
    ));
    let said = |core: &Core| -> Vec<String> {
        core.alerts
            .iter()
            .map(|a| a.message.clone())
            .filter(|m| m.contains("journal"))
            .collect()
    };
    let now = now_ms();
    core.journal
        .as_mut()
        .unwrap()
        .append_markout(1, 5, 1.0, 0.1);
    core.disk_tick(now);
    core.disk_tick(now + SAY_AFTER_MS - 1);
    assert!(said(&core).is_empty(), "{:?}", said(&core));
    core.disk_tick(now + SAY_AFTER_MS);
    core.disk_tick(now + SAY_AFTER_MS + 1_000);
    let alerts = said(&core);
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert!(
        alerts[0].starts_with("The trade journal cannot be written (")
            && alerts[0].contains("Check its folder"),
        "{alerts:?}"
    );
}

/// Two short failures half a minute apart are no alert: the ten seconds are those of the failure there is now (LEDGER
/// 378). One of them that stays is said ten seconds after it began.
#[test]
fn two_moments_a_little_apart_are_not_an_alert() {
    let (mut core, _rx, _ui) = offline_core(4);
    let dir = std::env::temp_dir().join(format!("kerf-core-twice-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let said = |core: &Core| -> usize {
        core.alerts
            .iter()
            .filter(|a| a.message.contains("journal"))
            .count()
    };
    // a journal in a folder that is not there, and one that is written
    let shut = |core: &mut Core, tid: u64| {
        let path = dir.join("gone").join("kerf-journal-test.jsonl");
        core.journal = Some(Journal::open(path, JOURNAL_LIMIT));
        let journal = core.journal.as_mut().unwrap();
        journal.append_markout(tid, 5, 1.0, 0.1);
    };
    let now = now_ms();
    shut(&mut core, 1);
    core.disk_tick(now);
    core.disk_tick(now + 2_000);
    core.journal = Some(Journal::open(
        dir.join("kerf-journal-test.jsonl"),
        JOURNAL_LIMIT,
    ));
    core.disk_tick(now + 3_000);
    let again = now + 30_000;
    shut(&mut core, 2);
    core.disk_tick(again);
    core.disk_tick(again + SAY_AFTER_MS - 1);
    assert_eq!(said(&core), 0, "a moment, twice");
    core.disk_tick(again + SAY_AFTER_MS);
    core.disk_tick(again + SAY_AFTER_MS + 1_000);
    assert_eq!(said(&core), 1, "this one stays");
    let _ = std::fs::remove_dir_all(&dir);
}

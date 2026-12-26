// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.3 tests of the market data recording as a setting: the config section, the core taking a
//! new size while it records (and again after the desk went off screen and came back), and the
//! answers the routes give for a desk that does not record.

use super::*;
use crate::config::RecordingSection;
use crate::recorder::{size, Limits, RING_BYTES};

fn scratch(tag: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "kerf-v123-record-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ))
}

#[test]
fn the_size_of_the_ring_is_a_setting_per_network() {
    let mut section = RecordingSection::default();
    assert!(section.is_default());
    assert_eq!(
        section.ring_bytes(Network::Mainnet),
        RING_BYTES,
        "64 MiB unless it is set"
    );
    section.set(Network::Mainnet, 2 * size::GIB);
    assert_eq!(section.ring_bytes(Network::Mainnet), 2 * size::GIB);
    assert_eq!(
        section.ring_bytes(Network::Testnet),
        RING_BYTES,
        "the other network is its own"
    );
    // the default size leaves the key out again
    section.set(Network::Mainnet, RING_BYTES);
    assert!(section.is_default());
    // anything out of range or not a number is held to what the setting allows
    for (gb, bytes) in [
        (Some(0.001), RING_BYTES),
        (Some(-3.0), RING_BYTES),
        (Some(f64::NAN), RING_BYTES),
        (Some(f64::INFINITY), RING_BYTES),
        (Some(500.0), 20 * size::GIB),
        (Some(5.0), 5 * size::GIB),
        (None, RING_BYTES),
    ] {
        let section = RecordingSection {
            testnet_gb: gb,
            ..RecordingSection::default()
        };
        assert_eq!(section.ring_bytes(Network::Testnet), bytes, "{gb:?}");
    }
}

#[test]
fn the_setting_is_kept_in_kerf_toml_and_a_default_file_stays_as_it_was() {
    let dir = scratch("toml");
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    cfg.save().unwrap();
    let plain = std::fs::read_to_string(&cfg.path).unwrap();
    assert!(
        !plain.contains("recording"),
        "a desk that never set it writes nothing about it:\n{plain}"
    );
    cfg.recording.set(Network::Mainnet, 10 * size::GIB);
    cfg.save().unwrap();
    let text = std::fs::read_to_string(&cfg.path).unwrap();
    assert!(
        text.contains("[recording]") && text.contains("mainnet_gb = 10.0"),
        "{text}"
    );
    assert!(!text.contains("testnet_gb"), "{text}");
    let loaded = Config::load(&cfg.path).unwrap();
    assert_eq!(
        loaded.recording.ring_bytes(Network::Mainnet),
        10 * size::GIB
    );
    assert_eq!(loaded.recording.ring_bytes(Network::Testnet), RING_BYTES);
    // a file written by hand: whole numbers and fractions
    std::fs::write(&cfg.path, "[recording]\nmainnet_gb = 1\ntestnet_gb = 0.5\n").unwrap();
    let by_hand = Config::load(&cfg.path).unwrap();
    assert_eq!(by_hand.recording.ring_bytes(Network::Mainnet), size::GIB);
    assert_eq!(
        by_hand.recording.ring_bytes(Network::Testnet),
        size::GIB / 2
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_core_takes_a_new_size_while_it_records_and_keeps_it_when_the_desk_comes_back() {
    let (mut core, _rx, _ui) = offline_core(4);
    let dir = scratch("core");
    core.recording_dir = Some(dir.clone());
    core.recorder = crate::recorder::Recorder::start_with(
        dir.clone(),
        Limits::for_ring(core.cfg.recording.ring_bytes(core.network)),
        now_ms(),
    );
    let info = core.on_api(ApiRequest::RecordInfo).unwrap();
    assert_eq!(info["ring_bytes"], RING_BYTES);
    assert_eq!(
        info["network"], "mainnet",
        "the route names the network it keeps the size for"
    );
    assert_eq!(info["on"], true);

    let answer = core
        .on_api(ApiRequest::RecordSize {
            bytes: 5 * size::GIB,
        })
        .unwrap();
    assert_eq!(answer["ring_bytes"], 5 * size::GIB);
    assert_eq!(core.recorder.ring_bytes(), 5 * size::GIB);
    assert_eq!(
        core.cfg.recording.ring_bytes(Network::Mainnet),
        5 * size::GIB
    );
    assert_eq!(
        core.on_api(ApiRequest::RecordInfo).unwrap()["ring_bytes"],
        5 * size::GIB
    );
    // the state frames carry it too: the REC chip's "used of" is the new size
    assert_eq!(core.recorder.status().ring_bytes, 5 * size::GIB);

    // the desk goes off screen (another account's desk in front) and comes back: the recorder
    // starts again with the size set, not the default
    core.on_api(ApiRequest::MuteUi(true)).unwrap();
    assert!(!core.recorder.is_on());
    core.on_api(ApiRequest::MuteUi(false)).unwrap();
    assert!(core.recorder.is_on());
    assert_eq!(core.recorder.status().ring_bytes, 5 * size::GIB);

    // a size of the default again
    let back = core
        .on_api(ApiRequest::RecordSize { bytes: RING_BYTES })
        .unwrap();
    assert_eq!(back["ring_bytes"], RING_BYTES);
    assert!(core.cfg.recording.is_default());
    core.recorder.finish();
    let _ = std::fs::remove_dir_all(dir);
}

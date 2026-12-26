// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

/// FNV-1a 64 of the decompressed bytes: the frames in `testdata/zstd` were made by Python's own
/// zstd (`compression.zstd`, levels 1 to 19, with a checksum, two frames, a skippable frame);
/// their lengths and hashes were taken from the bytes before compression.
fn fnv(data: &[u8]) -> u64 {
    data.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

macro_rules! frame {
    ($name:literal) => {
        (
            $name,
            &include_bytes!(concat!("testdata/zstd/", $name, ".zst"))[..],
        )
    };
}

const EXPECTED: [(&str, usize, u64); 11] = [
    ("text_l3", 50000, 0xde569e73fd079eb6),
    ("text_l19", 300000, 0x443bf298846c356a),
    ("floats_l1", 32000, 0x83170add0cbb5f7a),
    ("floats_l9", 80000, 0xe49da3578af22b99),
    ("noise", 10000, 0x346c175d41396a6a),
    ("zeros", 300000, 0x4fa0ef91d99420a5),
    ("empty", 0, 0xcbf29ce484222325),
    ("one_byte", 1, 0xaf63f54c86021707),
    ("two_frames", 12000, 0x82a080e598c99381),
    ("checksum", 20000, 0x1e399fcac74c0334),
    ("skippable", 3000, 0x17223e483526e8a9),
];

fn frames() -> [(&'static str, &'static [u8]); 11] {
    [
        frame!("text_l3"),
        frame!("text_l19"),
        frame!("floats_l1"),
        frame!("floats_l9"),
        frame!("noise"),
        frame!("zeros"),
        frame!("empty"),
        frame!("one_byte"),
        frame!("two_frames"),
        frame!("checksum"),
        frame!("skippable"),
    ]
}

#[test]
fn frames_of_another_encoder_decode_exactly() {
    for ((name, data), (expected_name, len, hash)) in frames().iter().zip(EXPECTED) {
        assert_eq!(*name, expected_name);
        let out = decompress(data, 1 << 24).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(out.len(), len, "{name}");
        assert_eq!(fnv(&out), hash, "{name}");
    }
}

#[test]
fn damaged_frames_are_refused_not_misread() {
    let (_, good) = frames()[1];
    // a byte changed anywhere in a compressed frame is refused or decodes to something else, and
    // never panics
    for at in (0..good.len()).step_by(97) {
        let mut bad = good.to_vec();
        bad[at] ^= 0x5a;
        if let Ok(out) = decompress(&bad, 1 << 24) {
            assert!(
                out.len() != 300_000 || fnv(&out) != EXPECTED[1].2,
                "flip at {at} went unnoticed"
            );
        }
    }
    // cut short anywhere: refused
    for cut in [1, 4, 5, 9, 100, good.len() / 2, good.len() - 1] {
        assert!(decompress(&good[..cut], 1 << 24).is_err(), "cut at {cut}");
    }
    assert!(decompress(b"PAR1", 1 << 20)
        .unwrap_err()
        .contains("not a Zstandard frame"));
    // the output limit holds
    let (_, zeros) = frames()[5];
    assert!(decompress(zeros, 1_000)
        .unwrap_err()
        .contains("more than 1000 bytes"));
}

#[test]
fn a_frame_that_needs_a_dictionary_is_refused() {
    // magic, a descriptor with a 1-byte dictionary id, a window byte, the id 7
    let frame = [0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x58, 0x07, 0x01, 0x00, 0x00];
    assert!(decompress(&frame, 1 << 20)
        .unwrap_err()
        .contains("dictionary"));
}

#[test]
fn random_bytes_never_panic() {
    let mut seed = 0x1234_5678_9abc_def0_u64;
    for _ in 0..2_000 {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let n = (seed % 300) as usize;
        let mut data = vec![0x28, 0xb5, 0x2f, 0xfd];
        let mut s = seed;
        for _ in 0..n {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            data.push(s as u8);
        }
        let _ = decompress(&data, 1 << 20);
    }
}

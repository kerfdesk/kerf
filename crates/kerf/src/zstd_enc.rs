// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A small Zstandard encoder (RFC 8878), the other half of `zstd.rs`, for the L2 recordings: one
//! frame per call, raw literals, matches found with a hash of four bytes, sequences coded with the
//! predefined FSE tables, no dictionary, no content checksum (the recording's own frames carry a
//! CRC-32). It never uses the repeat offsets and never Huffman-codes literals, so it gives up some
//! ratio to the reference encoder for a few hundred lines; what it writes is a plain, valid frame
//! that every Zstandard decoder reads, this crate's own included (`zstd::decompress`). A block that
//! would not come out smaller than its input is stored raw.
//!
//! This module is a child of `zstd`: it reads the decoder's FSE tables instead of building a second
//! copy, and encodes by the inverse of the decoder's own step. The decoder moves from state `S` to
//! `base(S) + bits`, where `bits` are the next `nb(S)` bits of the stream; going backwards from the
//! last sequence, the state before a symbol is the one of that symbol whose interval holds the next
//! state, and the bits are the distance from its base.

use super::{FseTable, LL_BASE, LL_DEFAULT, ML_BASE, ML_DEFAULT, OF_DEFAULT};

/// A block holds at most this much of the input (the format's own limit).
const BLOCK_IN: usize = 128 * 1024;
/// Shortest match worth a sequence (the format allows 3).
const MIN_MATCH: usize = 4;
const HASH_BITS: u32 = 15;
const MAGIC: u32 = 0xfd2f_b528;

/// The bits of a backward stream, written in the order the decoder reads them reversed: the last
/// thing written is the first thing read.
#[derive(Default)]
struct BitWriter {
    bytes: Vec<u8>,
    acc: u64,
    count: u32,
}

impl BitWriter {
    fn put(&mut self, value: u64, bits: u32) {
        debug_assert!(bits <= 32 && (bits == 0 || value >> bits == 0));
        self.acc |= value << self.count;
        self.count += bits;
        while self.count >= 8 {
            self.bytes.push(self.acc as u8);
            self.acc >>= 8;
            self.count -= 8;
        }
    }

    /// The end marker (a one bit above the last data bit), padded to a whole byte.
    fn finish(mut self) -> Vec<u8> {
        self.put(1, 1);
        if self.count > 0 {
            self.bytes.push(self.acc as u8);
        }
        self.bytes
    }
}

/// The code of a value in a base table (`LL_BASE` / `ML_BASE`): the last entry whose base is not
/// above it.
fn code_of(table: &[(u32, u32)], value: u32) -> usize {
    table.partition_point(|(base, _)| *base <= value) - 1
}

/// The state of `table` that decodes to `symbol` and from which the decoder moves to `next`; any
/// state of the symbol when there is no next one (the last sequence).
fn state_for(table: &FseTable, symbol: u8, next: Option<usize>) -> usize {
    table
        .entries
        .iter()
        .position(|e| {
            e.symbol == symbol
                && next.is_none_or(|x| {
                    let base = usize::from(e.base);
                    x >= base && x < base + (1usize << e.bits)
                })
        })
        .expect("the intervals of a symbol's states cover every state")
}

/// One sequence: `lit` literals, then a copy of `len` bytes from `offset` bytes back.
struct Sequence {
    lit: u32,
    len: u32,
    offset: u32,
}

fn hash4(bytes: &[u8]) -> usize {
    let v = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    (v.wrapping_mul(0x9E37_79B1) >> (32 - HASH_BITS)) as usize
}

/// The compressed block of `input[start..end]`, or `None` when raw is as small.
fn compressed_block(input: &[u8], start: usize, end: usize, heads: &mut [u32]) -> Option<Vec<u8>> {
    let mut sequences: Vec<Sequence> = Vec::new();
    let mut literals: Vec<u8> = Vec::new();
    let (mut at, mut anchor) = (start, start);
    while at + MIN_MATCH <= end {
        let slot = hash4(&input[at..]);
        let candidate = heads[slot] as usize;
        heads[slot] = at as u32 + 1;
        if candidate != 0 {
            let from = candidate - 1;
            if input[from..from + MIN_MATCH] == input[at..at + MIN_MATCH] {
                let mut len = MIN_MATCH;
                while at + len < end && input[from + len] == input[at + len] {
                    len += 1;
                }
                literals.extend_from_slice(&input[anchor..at]);
                sequences.push(Sequence {
                    lit: (at - anchor) as u32,
                    len: len as u32,
                    offset: (at - from) as u32,
                });
                // the positions inside the match are found by later ones too
                for inside in at + 1..(at + len).min(end.saturating_sub(MIN_MATCH - 1)) {
                    heads[hash4(&input[inside..])] = inside as u32 + 1;
                }
                at += len;
                anchor = at;
                continue;
            }
        }
        at += 1;
    }
    literals.extend_from_slice(&input[anchor..end]);
    if sequences.is_empty() {
        return None;
    }

    let mut out = Vec::with_capacity((end - start) / 2 + 32);
    // the literals, raw
    let size = literals.len();
    match size {
        0..=31 => out.push((size << 3) as u8),
        32..=4095 => {
            out.push((((size & 15) << 4) | 0b0100) as u8);
            out.push((size >> 4) as u8);
        }
        _ => {
            out.push((((size & 15) << 4) | 0b1100) as u8);
            out.push((size >> 4) as u8);
            out.push((size >> 12) as u8);
        }
    }
    out.extend_from_slice(&literals);

    // the number of sequences, and the modes: the predefined table for all three
    let count = sequences.len();
    if count < 128 {
        out.push(count as u8);
    } else if count < 0x7f00 {
        out.push((count >> 8) as u8 + 128);
        out.push(count as u8);
    } else {
        out.push(255);
        let rest = count - 0x7f00;
        out.push(rest as u8);
        out.push((rest >> 8) as u8);
    }
    out.push(0);

    let ll = FseTable::build(&LL_DEFAULT, 6).expect("the predefined table");
    let of = FseTable::build(&OF_DEFAULT, 5).expect("the predefined table");
    let ml = FseTable::build(&ML_DEFAULT, 6).expect("the predefined table");
    // the codes of every sequence and the extra bits they carry: (code, extra value, extra bits)
    struct Coded {
        ll: (u8, u32, u32),
        ml: (u8, u32, u32),
        of: (u8, u32, u32),
    }
    let coded: Vec<Coded> = sequences
        .iter()
        .map(|s| {
            let lc = code_of(&LL_BASE, s.lit);
            let mc = code_of(&ML_BASE, s.len);
            // never a repeat offset: the value of a real offset is the offset plus three
            let value = s.offset + 3;
            let oc = 31 - value.leading_zeros();
            Coded {
                ll: (lc as u8, s.lit - LL_BASE[lc].0, LL_BASE[lc].1),
                ml: (mc as u8, s.len - ML_BASE[mc].0, ML_BASE[mc].1),
                of: (oc as u8, value - (1 << oc), oc),
            }
        })
        .collect();
    // the states, from the last sequence back to the first
    let mut states = vec![(0usize, 0usize, 0usize); count];
    for n in (0..count).rev() {
        let next = states.get(n + 1).copied();
        states[n] = (
            state_for(&ll, coded[n].ll.0, next.map(|s| s.0)),
            state_for(&of, coded[n].of.0, next.map(|s| s.1)),
            state_for(&ml, coded[n].ml.0, next.map(|s| s.2)),
        );
    }
    let mut bits = BitWriter::default();
    for n in (0..count).rev() {
        if n + 1 < count {
            // what the decoder reads after sequence `n`: the new states of LL, ML, OF
            let (ls, os, ms) = states[n];
            let (nl, no, nm) = states[n + 1];
            let (e_of, e_ml, e_ll) = (of.entries[os], ml.entries[ms], ll.entries[ls]);
            bits.put((no - usize::from(e_of.base)) as u64, u32::from(e_of.bits));
            bits.put((nm - usize::from(e_ml.base)) as u64, u32::from(e_ml.bits));
            bits.put((nl - usize::from(e_ll.base)) as u64, u32::from(e_ll.bits));
        }
        let c = &coded[n];
        bits.put(u64::from(c.ll.1), c.ll.2);
        bits.put(u64::from(c.ml.1), c.ml.2);
        bits.put(u64::from(c.of.1), c.of.2);
    }
    let (ls, os, ms) = states[0];
    bits.put(ms as u64, ml.log);
    bits.put(os as u64, of.log);
    bits.put(ls as u64, ll.log);
    out.extend_from_slice(&bits.finish());
    (out.len() < end - start).then_some(out)
}

/// `input` as one Zstandard frame.
pub fn compress(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() / 2 + 32);
    out.extend_from_slice(&MAGIC.to_le_bytes());
    // a single segment: the window is the content, so the frame header names the content's size
    let size = input.len() as u64;
    if size < 256 {
        out.push(0x20);
        out.push(size as u8);
    } else if size < 65_792 {
        out.push(0x60);
        out.extend_from_slice(&((size - 256) as u16).to_le_bytes());
    } else {
        out.push(0xa0);
        out.extend_from_slice(&(size as u32).to_le_bytes());
    }
    let mut heads = vec![0u32; 1 << HASH_BITS];
    let mut start = 0;
    loop {
        let end = (start + BLOCK_IN).min(input.len());
        let last = u32::from(end == input.len());
        match compressed_block(input, start, end, &mut heads) {
            Some(block) => {
                let header = last | (2 << 1) | ((block.len() as u32) << 3);
                out.extend_from_slice(&header.to_le_bytes()[..3]);
                out.extend_from_slice(&block);
            }
            None => {
                let header = last | ((end - start) as u32) << 3;
                out.extend_from_slice(&header.to_le_bytes()[..3]);
                out.extend_from_slice(&input[start..end]);
            }
        }
        if end == input.len() {
            break;
        }
        start = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::super::decompress;
    use super::*;

    /// A deterministic mix of text-like repeats and noise, `n` bytes.
    fn sample(n: usize, seed: u64) -> Vec<u8> {
        let mut state = seed | 1;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let words: Vec<Vec<u8>> = (0..40)
            .map(|_| {
                (0..3 + next() % 9)
                    .map(|_| b'a' + (next() % 26) as u8)
                    .collect()
            })
            .collect();
        let mut out = Vec::with_capacity(n);
        while out.len() < n {
            if next() % 5 == 0 {
                out.push(next() as u8);
            } else {
                out.extend_from_slice(&words[(next() % 40) as usize]);
                out.push(b' ');
            }
        }
        out.truncate(n);
        out
    }

    #[test]
    fn what_it_writes_the_decoder_reads_back_exactly() {
        for (n, seed) in [
            (0, 1),
            (1, 2),
            (5, 3),
            (31, 4),
            (255, 5),
            (256, 6),
            (1_000, 7),
            (4_095, 8),
            (4_096, 9),
            (40_000, 10),
            (65_791, 11),
            (65_792, 12),
            (200_000, 13),
            (300_001, 14),
        ] {
            let data = sample(n, seed);
            let frame = compress(&data);
            let back = decompress(&frame, 1 << 24).unwrap_or_else(|e| panic!("{n} bytes: {e}"));
            assert_eq!(back, data, "{n} bytes");
        }
    }

    #[test]
    fn repeated_data_shrinks_and_noise_does_not_grow_much() {
        let text = sample(60_000, 21);
        let frame = compress(&text);
        assert!(
            frame.len() * 10 < text.len() * 9,
            "text: {} -> {}",
            text.len(),
            frame.len()
        );
        let zeros = vec![0u8; 100_000];
        assert!(
            compress(&zeros).len() < 200,
            "zeros: {}",
            compress(&zeros).len()
        );
        // noise is stored raw: the frame costs its header and one block header more
        let mut state = 0x1234_5678_9abc_def1u64;
        let noise: Vec<u8> = (0..20_000)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state as u8
            })
            .collect();
        let frame = compress(&noise);
        assert!(frame.len() <= noise.len() + 16, "noise: {}", frame.len());
        assert_eq!(decompress(&frame, 1 << 20).unwrap(), noise);
    }

    #[test]
    fn many_sequences_and_long_distances() {
        // a long block of tiny matches (the sequence count needs its two-byte form) and a match
        // reaching back across a block boundary
        let mut data = Vec::new();
        for i in 0..40_000u32 {
            data.extend_from_slice(&(i % 977).to_le_bytes());
        }
        let frame = compress(&data);
        assert!(
            frame.len() < data.len() / 3,
            "{} -> {}",
            data.len(),
            frame.len()
        );
        assert_eq!(decompress(&frame, 1 << 24).unwrap(), data);
        let mut far = sample(70_000, 31);
        let head: Vec<u8> = far[..5_000].to_vec();
        far.extend_from_slice(&sample(140_000, 32));
        far.extend_from_slice(&head);
        assert_eq!(decompress(&compress(&far), 1 << 24).unwrap(), far);
    }

    /// With `KERF_ZSTD_DUMP=<folder>` the frames of a few inputs are written there, with the bytes
    /// they hold, for a check against a reference decoder (`python -c "import compression.zstd"`).
    /// Without the variable it does nothing.
    #[test]
    fn frames_for_a_reference_decoder() {
        let Some(dir) = std::env::var_os("KERF_ZSTD_DUMP") else {
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        std::fs::create_dir_all(&dir).unwrap();
        for (name, n, seed) in [
            ("empty", 0, 1),
            ("tiny", 31, 2),
            ("mid", 40_000, 3),
            ("big", 300_001, 4),
        ] {
            let data = sample(n, seed);
            std::fs::write(dir.join(format!("{name}.raw")), &data).unwrap();
            std::fs::write(dir.join(format!("{name}.zst")), compress(&data)).unwrap();
        }
    }

    /// The same bytes always give the same frame (the recordings are compared byte for byte).
    #[test]
    fn the_output_is_deterministic() {
        let data = sample(50_000, 41);
        assert_eq!(compress(&data), compress(&data));
    }
}

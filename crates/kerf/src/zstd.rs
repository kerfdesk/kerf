// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A Zstandard decoder (RFC 8878), for the ZSTD pages of imported Parquet files: frames of raw,
//! RLE and compressed blocks, Huffman-coded literals (one or four streams, FSE-coded or direct
//! weights, a table repeated from the block before), FSE-coded sequences (predefined, RLE, coded
//! and repeated tables) and the three repeat offsets. Skippable frames are skipped. Frames that
//! need a dictionary are refused. The content checksum is read past, not checked: a page that
//! does not decode to its stated size is refused by the Parquet reader anyway.

/// The most a frame may say its window is.
const MAX_WINDOW: u64 = 1 << 31;
/// The most one block decodes to.
const MAX_BLOCK: usize = 128 * 1024;

/// A bit stream read backwards from its last byte, after the marker bit; reading past its start
/// gives zeros, and says so.
struct Backward<'a> {
    data: &'a [u8],
    /// bits left to read, counted from the start of `data`
    pos: i64,
}

impl<'a> Backward<'a> {
    fn new(data: &'a [u8]) -> Result<Self, String> {
        let last = *data.last().ok_or("an empty bit stream")?;
        if last == 0 {
            return Err("a bit stream without its end marker".into());
        }
        let pos = data.len() as i64 * 8 - i64::from(last.leading_zeros()) - 1;
        Ok(Backward { data, pos })
    }

    fn bit_at(&self, i: i64) -> u64 {
        if i < 0 {
            0
        } else {
            u64::from(self.data[(i / 8) as usize] >> (i % 8) & 1)
        }
    }

    fn peek(&self, n: u32) -> u64 {
        let mut v = 0u64;
        for k in 0..i64::from(n) {
            v = (v << 1) | self.bit_at(self.pos - 1 - k);
        }
        v
    }

    fn read(&mut self, n: u32) -> u64 {
        let v = self.peek(n);
        self.pos -= i64::from(n);
        v
    }

    /// More was read than the stream holds.
    fn overflowed(&self) -> bool {
        self.pos < 0
    }

    fn finished(&self) -> bool {
        self.pos == 0
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct FseEntry {
    symbol: u8,
    bits: u8,
    base: u16,
}

#[derive(Debug, Clone, Default)]
struct FseTable {
    log: u32,
    entries: Vec<FseEntry>,
}

fn high_bit(v: u32) -> u32 {
    31 - v.leading_zeros()
}

impl FseTable {
    fn build(norm: &[i16], log: u32) -> Result<FseTable, String> {
        let size = 1usize << log;
        if norm.iter().filter(|n| **n == -1).count() >= size {
            return Err("an FSE table of only rare symbols".into());
        }
        let mut entries = vec![FseEntry::default(); size];
        let mut high = size - 1;
        let mut next = vec![0u32; norm.len()];
        for (s, &n) in norm.iter().enumerate() {
            if n == -1 {
                entries[high].symbol = s as u8;
                high = high.wrapping_sub(1);
                next[s] = 1;
            } else {
                next[s] = n.max(0) as u32;
            }
        }
        let step = (size >> 1) + (size >> 3) + 3;
        let mask = size - 1;
        let mut position = 0usize;
        for (s, &n) in norm.iter().enumerate() {
            for _ in 0..n.max(0) {
                entries[position].symbol = s as u8;
                loop {
                    position = (position + step) & mask;
                    if high == usize::MAX || position <= high {
                        break;
                    }
                }
            }
        }
        if position != 0 {
            return Err("an FSE table whose counts do not fill it".into());
        }
        for entry in entries.iter_mut() {
            let s = usize::from(entry.symbol);
            let state = next[s];
            next[s] += 1;
            if state == 0 {
                return Err("an FSE table with a symbol of no count".into());
            }
            let bits = log - high_bit(state);
            entry.bits = bits as u8;
            entry.base = ((state << bits) as usize - size) as u16;
        }
        Ok(FseTable { log, entries })
    }

    fn rle(symbol: u8) -> FseTable {
        FseTable {
            log: 0,
            entries: vec![FseEntry {
                symbol,
                bits: 0,
                base: 0,
            }],
        }
    }
}

/// Reads a table description (normalized counts) at the start of `data`; answers the table and
/// the bytes it took.
fn read_counts(data: &[u8], max_symbol: usize, max_log: u32) -> Result<(FseTable, usize), String> {
    let mut bit = 0usize;
    let get = |bit: usize, n: u32| -> u32 {
        let mut v = 0u32;
        for k in 0..n as usize {
            let i = bit + k;
            if let Some(b) = data.get(i / 8) {
                v |= u32::from(b >> (i % 8) & 1) << k;
            }
        }
        v
    };
    let log = get(bit, 4) + 5;
    bit += 4;
    if log > max_log {
        return Err(format!("an FSE accuracy of {log} above {max_log}"));
    }
    let mut remaining: i32 = (1 << log) + 1;
    let mut threshold: i32 = 1 << log;
    let mut nb_bits = log + 1;
    let mut norm: Vec<i16> = Vec::new();
    let mut previous_zero = false;
    while remaining > 1 && norm.len() <= max_symbol {
        if previous_zero {
            loop {
                let repeat = get(bit, 2);
                bit += 2;
                norm.extend(std::iter::repeat_n(0, repeat as usize));
                if repeat != 3 {
                    break;
                }
                if norm.len() > max_symbol {
                    return Err("an FSE description with too many symbols".into());
                }
            }
            if norm.len() > max_symbol {
                break;
            }
        }
        let max = (2 * threshold - 1) - remaining;
        let low = get(bit, nb_bits - 1) as i32;
        let mut count = if low < max {
            bit += (nb_bits - 1) as usize;
            low
        } else {
            let mut c = get(bit, nb_bits) as i32;
            if c >= threshold {
                c -= max;
            }
            bit += nb_bits as usize;
            c
        };
        count -= 1;
        remaining -= count.abs();
        norm.push(count as i16);
        previous_zero = count == 0;
        while remaining < threshold && threshold > 1 {
            nb_bits -= 1;
            threshold >>= 1;
        }
    }
    if remaining != 1 || norm.len() > max_symbol + 1 {
        return Err("an FSE description whose counts do not add up".into());
    }
    let used = bit.div_ceil(8);
    if used > data.len() {
        return Err("an FSE description runs past its block".into());
    }
    Ok((FseTable::build(&norm, log)?, used))
}

const LL_DEFAULT: [i16; 36] = [
    4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
    -1, -1, -1, -1,
];
const ML_DEFAULT: [i16; 53] = [
    1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1,
];
const OF_DEFAULT: [i16; 29] = [
    1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
];

const LL_BASE: [(u32, u32); 36] = [
    (0, 0),
    (1, 0),
    (2, 0),
    (3, 0),
    (4, 0),
    (5, 0),
    (6, 0),
    (7, 0),
    (8, 0),
    (9, 0),
    (10, 0),
    (11, 0),
    (12, 0),
    (13, 0),
    (14, 0),
    (15, 0),
    (16, 1),
    (18, 1),
    (20, 1),
    (22, 1),
    (24, 2),
    (28, 2),
    (32, 3),
    (40, 3),
    (48, 4),
    (64, 6),
    (128, 7),
    (256, 8),
    (512, 9),
    (1024, 10),
    (2048, 11),
    (4096, 12),
    (8192, 13),
    (16384, 14),
    (32768, 15),
    (65536, 16),
];
const ML_BASE: [(u32, u32); 53] = [
    (3, 0),
    (4, 0),
    (5, 0),
    (6, 0),
    (7, 0),
    (8, 0),
    (9, 0),
    (10, 0),
    (11, 0),
    (12, 0),
    (13, 0),
    (14, 0),
    (15, 0),
    (16, 0),
    (17, 0),
    (18, 0),
    (19, 0),
    (20, 0),
    (21, 0),
    (22, 0),
    (23, 0),
    (24, 0),
    (25, 0),
    (26, 0),
    (27, 0),
    (28, 0),
    (29, 0),
    (30, 0),
    (31, 0),
    (32, 0),
    (33, 0),
    (34, 0),
    (35, 1),
    (37, 1),
    (39, 1),
    (41, 1),
    (43, 2),
    (47, 2),
    (51, 3),
    (59, 3),
    (67, 4),
    (83, 4),
    (99, 5),
    (131, 7),
    (259, 8),
    (515, 9),
    (1027, 10),
    (2051, 11),
    (4099, 12),
    (8195, 13),
    (16387, 14),
    (32771, 15),
    (65539, 16),
];

#[derive(Debug, Clone, Default)]
struct Huffman {
    log: u32,
    /// (symbol, bits) for every value of `log` bits
    table: Vec<(u8, u8)>,
}

impl Huffman {
    fn from_weights(mut weights: Vec<u8>) -> Result<Huffman, String> {
        if weights.is_empty() || weights.len() > 255 {
            return Err("a Huffman tree of no or too many weights".into());
        }
        let total: u32 = weights
            .iter()
            .filter(|w| **w > 0)
            .map(|w| 1u32 << (w - 1))
            .sum();
        if total == 0 {
            return Err("a Huffman tree of zero weights".into());
        }
        let log = high_bit(total) + 1;
        if log > 11 {
            return Err("a Huffman tree deeper than 11 bits".into());
        }
        let left = (1u32 << log) - total;
        if !left.is_power_of_two() {
            return Err("a Huffman tree that does not close".into());
        }
        weights.push((high_bit(left) + 1) as u8);
        let mut rank_count = vec![0u32; log as usize + 2];
        for &w in &weights {
            if u32::from(w) > log {
                return Err("a Huffman weight above the tree's depth".into());
            }
            rank_count[w as usize] += 1;
        }
        let mut rank_start = vec![0u32; log as usize + 2];
        let mut next = 0u32;
        for w in 1..=log as usize {
            rank_start[w] = next;
            next += rank_count[w] << (w - 1);
        }
        let mut table = vec![(0u8, 0u8); 1 << log];
        for (symbol, &w) in weights.iter().enumerate() {
            if w == 0 {
                continue;
            }
            let length = (1u32 << w) >> 1;
            let start = rank_start[w as usize];
            for i in start..start + length {
                table[i as usize] = (symbol as u8, (log + 1 - u32::from(w)) as u8);
            }
            rank_start[w as usize] += length;
        }
        Ok(Huffman { log, table })
    }

    /// Reads a tree description; answers the tree and the bytes it took.
    fn read(data: &[u8]) -> Result<(Huffman, usize), String> {
        let header = *data.first().ok_or("a Huffman tree without its header")?;
        if header >= 128 {
            let count = usize::from(header - 127);
            let bytes = count.div_ceil(2);
            let raw = data
                .get(1..1 + bytes)
                .ok_or("a Huffman tree runs past its block")?;
            let weights = (0..count)
                .map(|i| {
                    let b = raw[i / 2];
                    if i % 2 == 0 {
                        b >> 4
                    } else {
                        b & 0x0f
                    }
                })
                .collect();
            return Ok((Huffman::from_weights(weights)?, 1 + bytes));
        }
        let size = usize::from(header);
        let body = data
            .get(1..1 + size)
            .ok_or("a Huffman tree runs past its block")?;
        let (fse, used) = read_counts(body, 255, 6)?;
        let mut stream = Backward::new(&body[used..])?;
        let mut weights = Vec::new();
        let mut s1 = stream.read(fse.log) as usize;
        let mut s2 = stream.read(fse.log) as usize;
        let decode = |state: &mut usize, stream: &mut Backward| -> u8 {
            let e = fse.entries[*state];
            *state = usize::from(e.base) + stream.read(u32::from(e.bits)) as usize;
            e.symbol
        };
        loop {
            if weights.len() > 255 {
                return Err("a Huffman tree of too many weights".into());
            }
            weights.push(decode(&mut s1, &mut stream));
            if stream.overflowed() {
                weights.push(fse.entries[s2].symbol);
                break;
            }
            weights.push(decode(&mut s2, &mut stream));
            if stream.overflowed() {
                weights.push(fse.entries[s1].symbol);
                break;
            }
        }
        Ok((Huffman::from_weights(weights)?, 1 + size))
    }

    fn decode_stream(&self, data: &[u8], count: usize, out: &mut Vec<u8>) -> Result<(), String> {
        let mut stream = Backward::new(data)?;
        for _ in 0..count {
            let (symbol, bits) = self.table[stream.peek(self.log) as usize];
            stream.pos -= i64::from(bits);
            out.push(symbol);
        }
        if !stream.finished() {
            return Err("a Huffman stream that does not end where it should".into());
        }
        Ok(())
    }
}

/// What carries over from one block to the next within a frame.
#[derive(Default)]
struct Carry {
    huffman: Option<Huffman>,
    ll: Option<FseTable>,
    of: Option<FseTable>,
    ml: Option<FseTable>,
    rep: [usize; 3],
}

fn literals(block: &[u8], carry: &mut Carry) -> Result<(Vec<u8>, usize), String> {
    let b0 = *block.first().ok_or("a block without literals")?;
    let kind = b0 & 3;
    let format = (b0 >> 2) & 3;
    let byte = |i: usize| -> Result<usize, String> {
        block
            .get(i)
            .map(|b| usize::from(*b))
            .ok_or_else(|| "a literals header ends early".to_string())
    };
    if kind < 2 {
        let (size, header) = match format {
            0 | 2 => (usize::from(b0 >> 3), 1),
            1 => ((usize::from(b0) >> 4) + (byte(1)? << 4), 2),
            _ => (
                (usize::from(b0) >> 4) + (byte(1)? << 4) + (byte(2)? << 12),
                3,
            ),
        };
        return if kind == 0 {
            let raw = block
                .get(header..header + size)
                .ok_or("raw literals run past the block")?;
            Ok((raw.to_vec(), header + size))
        } else {
            let b = *block.get(header).ok_or("RLE literals without their byte")?;
            Ok((vec![b; size], header + 1))
        };
    }
    let (header, regen, compressed, streams) = match format {
        0 | 1 => {
            let v = usize::from(b0) | byte(1)? << 8 | byte(2)? << 16;
            (
                3,
                (v >> 4) & 0x3ff,
                (v >> 14) & 0x3ff,
                if format == 0 { 1 } else { 4 },
            )
        }
        2 => {
            let v = usize::from(b0) | byte(1)? << 8 | byte(2)? << 16 | byte(3)? << 24;
            (4, (v >> 4) & 0x3fff, (v >> 18) & 0x3fff, 4)
        }
        _ => {
            let v =
                usize::from(b0) | byte(1)? << 8 | byte(2)? << 16 | byte(3)? << 24 | byte(4)? << 32;
            (5, (v >> 4) & 0x3ffff, (v >> 22) & 0x3ffff, 4)
        }
    };
    let body = block
        .get(header..header + compressed)
        .ok_or("compressed literals run past the block")?;
    let mut at = 0;
    if kind == 2 {
        let (tree, used) = Huffman::read(body)?;
        carry.huffman = Some(tree);
        at = used;
    }
    let tree = carry
        .huffman
        .as_ref()
        .ok_or("literals that repeat a Huffman tree no block gave")?;
    let mut out = Vec::with_capacity(regen);
    let data = &body[at..];
    if streams == 1 {
        tree.decode_stream(data, regen, &mut out)?;
    } else {
        let jump = data
            .get(..6)
            .ok_or("four literal streams without their sizes")?;
        let sizes = [
            usize::from(u16::from_le_bytes([jump[0], jump[1]])),
            usize::from(u16::from_le_bytes([jump[2], jump[3]])),
            usize::from(u16::from_le_bytes([jump[4], jump[5]])),
        ];
        let each = regen.div_ceil(4);
        let mut start = 6;
        for (i, size) in sizes.iter().enumerate() {
            let s = data
                .get(start..start + size)
                .ok_or("a literal stream runs past its block")?;
            tree.decode_stream(s, each, &mut out)?;
            start += size;
            let _ = i;
        }
        let last = data
            .get(start..)
            .ok_or("the last literal stream is missing")?;
        tree.decode_stream(last, regen.saturating_sub(3 * each), &mut out)?;
    }
    Ok((out, header + compressed))
}

/// What one of the three sequence tables is: its predefined distribution and its bounds.
struct TableKind {
    default: &'static [i16],
    default_log: u32,
    max_symbol: usize,
    max_log: u32,
}

const LL_KIND: TableKind = TableKind {
    default: &LL_DEFAULT,
    default_log: 6,
    max_symbol: 35,
    max_log: 9,
};
const OF_KIND: TableKind = TableKind {
    default: &OF_DEFAULT,
    default_log: 5,
    max_symbol: 31,
    max_log: 8,
};
const ML_KIND: TableKind = TableKind {
    default: &ML_DEFAULT,
    default_log: 6,
    max_symbol: 52,
    max_log: 9,
};

fn table_for(
    mode: u8,
    data: &[u8],
    at: &mut usize,
    kind: &TableKind,
    slot: &mut Option<FseTable>,
) -> Result<(), String> {
    let TableKind {
        default,
        default_log,
        max_symbol,
        max_log,
    } = *kind;
    match mode {
        0 => *slot = Some(FseTable::build(default, default_log)?),
        1 => {
            let symbol = *data.get(*at).ok_or("an RLE table without its symbol")?;
            if usize::from(symbol) > max_symbol {
                return Err("an RLE symbol out of range".into());
            }
            *at += 1;
            *slot = Some(FseTable::rle(symbol));
        }
        2 => {
            let (table, used) = read_counts(data.get(*at..).unwrap_or(&[]), max_symbol, max_log)?;
            *at += used;
            *slot = Some(table);
        }
        _ => {
            if slot.is_none() {
                return Err("sequences that repeat a table no block gave".into());
            }
        }
    }
    Ok(())
}

fn block(
    data: &[u8],
    out: &mut Vec<u8>,
    frame_start: usize,
    carry: &mut Carry,
) -> Result<(), String> {
    let (lits, mut at) = literals(data, carry)?;
    let b0 = *data.get(at).ok_or("a block without its sequences")?;
    let count = if b0 == 0 {
        out.extend_from_slice(&lits);
        return Ok(());
    } else if b0 < 128 {
        at += 1;
        usize::from(b0)
    } else if b0 < 255 {
        let b1 = *data.get(at + 1).ok_or("a sequence count ends early")?;
        at += 2;
        (usize::from(b0 - 128) << 8) + usize::from(b1)
    } else {
        let b = data
            .get(at + 1..at + 3)
            .ok_or("a sequence count ends early")?;
        at += 3;
        usize::from(b[0]) + (usize::from(b[1]) << 8) + 0x7f00
    };
    let modes = *data.get(at).ok_or("sequences without their modes")?;
    at += 1;
    table_for(modes >> 6, data, &mut at, &LL_KIND, &mut carry.ll)?;
    table_for((modes >> 4) & 3, data, &mut at, &OF_KIND, &mut carry.of)?;
    table_for((modes >> 2) & 3, data, &mut at, &ML_KIND, &mut carry.ml)?;
    let (ll, of, ml) = (
        carry.ll.as_ref().ok_or("no literal length table")?,
        carry.of.as_ref().ok_or("no offset table")?,
        carry.ml.as_ref().ok_or("no match length table")?,
    );
    let mut stream = Backward::new(data.get(at..).ok_or("sequences without their bits")?)?;
    let block_start = out.len();
    let mut sl = stream.read(ll.log) as usize;
    let mut so = stream.read(of.log) as usize;
    let mut sm = stream.read(ml.log) as usize;
    let mut lit_at = 0usize;
    for n in 0..count {
        let (lc, oc, mc) = (
            ll.entries[sl].symbol,
            of.entries[so].symbol,
            ml.entries[sm].symbol,
        );
        if oc > 31 {
            return Err("an offset code out of range".into());
        }
        let offset_value = (1usize << oc) + stream.read(u32::from(oc)) as usize;
        let (mb, mbits) = ML_BASE[usize::from(mc)];
        let match_len = mb as usize + stream.read(mbits) as usize;
        let (lb, lbits) = LL_BASE[usize::from(lc)];
        let lit_len = lb as usize + stream.read(lbits) as usize;
        let rep = &mut carry.rep;
        let offset = if offset_value > 3 {
            let o = offset_value - 3;
            *rep = [o, rep[0], rep[1]];
            o
        } else {
            let index = if lit_len == 0 {
                offset_value
            } else {
                offset_value - 1
            };
            let o = match index {
                0 => rep[0],
                1 => rep[1],
                2 => rep[2],
                _ => rep[0].wrapping_sub(1),
            };
            if o == 0 {
                return Err("a repeat offset of zero".into());
            }
            match index {
                0 => {}
                1 => *rep = [o, rep[0], rep[2]],
                _ => *rep = [o, rep[0], rep[1]],
            }
            o
        };
        let lits_part = lits
            .get(lit_at..lit_at + lit_len)
            .ok_or("a sequence takes more literals than the block has")?;
        out.extend_from_slice(lits_part);
        lit_at += lit_len;
        if offset > out.len() - frame_start {
            return Err("a match before the start of the frame".into());
        }
        if out.len() + match_len > block_start + MAX_BLOCK {
            return Err("a block that decodes to more than 128 KiB".into());
        }
        let start = out.len() - offset;
        for i in 0..match_len {
            let b = out[start + i];
            out.push(b);
        }
        if n + 1 < count {
            let e = ll.entries[sl];
            sl = usize::from(e.base) + stream.read(u32::from(e.bits)) as usize;
            let e = ml.entries[sm];
            sm = usize::from(e.base) + stream.read(u32::from(e.bits)) as usize;
            let e = of.entries[so];
            so = usize::from(e.base) + stream.read(u32::from(e.bits)) as usize;
        }
        if stream.overflowed() {
            return Err("the sequences read past their bits".into());
        }
    }
    if !stream.finished() {
        return Err("the sequences do not end where their bits do".into());
    }
    out.extend_from_slice(lits.get(lit_at..).unwrap_or(&[]));
    Ok(())
}

/// Decompresses every frame of `input`; refuses more than `limit` bytes of output.
pub fn decompress(input: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < input.len() {
        let magic = input
            .get(pos..pos + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .ok_or("a frame ends before its magic number")?;
        pos += 4;
        if magic & 0xffff_fff0 == 0x184d_2a50 {
            let size = input
                .get(pos..pos + 4)
                .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
                .ok_or("a skippable frame ends early")?;
            pos += 4 + size;
            continue;
        }
        if magic != 0xfd2f_b528 {
            return Err("not a Zstandard frame".into());
        }
        let descriptor = *input.get(pos).ok_or("a frame without its header")?;
        pos += 1;
        let fcs_flag = descriptor >> 6;
        let single = descriptor & 0x20 != 0;
        let checksum = descriptor & 0x04 != 0;
        let dict_flag = descriptor & 3;
        if descriptor & 0x08 != 0 {
            return Err("a frame header with its reserved bit set".into());
        }
        if !single {
            let w = *input.get(pos).ok_or("a frame without its window")?;
            pos += 1;
            let exponent = u64::from(w >> 3) + 10;
            let base = 1u64 << exponent;
            let window = base + (base / 8) * u64::from(w & 7);
            if window > MAX_WINDOW {
                return Err("a frame with a window above 2 GiB".into());
            }
        }
        let dict_len = [0usize, 1, 2, 4][usize::from(dict_flag)];
        let dict = input
            .get(pos..pos + dict_len)
            .ok_or("a frame header ends early")?;
        if dict.iter().any(|b| *b != 0) {
            return Err("a frame that needs a dictionary".into());
        }
        pos += dict_len;
        let fcs_len = match fcs_flag {
            0 => usize::from(single),
            1 => 2,
            2 => 4,
            _ => 8,
        };
        if input.get(pos..pos + fcs_len).is_none() {
            return Err("a frame header ends early".into());
        }
        pos += fcs_len;
        let frame_start = out.len();
        let mut carry = Carry {
            rep: [1, 4, 8],
            ..Carry::default()
        };
        loop {
            let h = input.get(pos..pos + 3).ok_or("a block header ends early")?;
            pos += 3;
            let header = u32::from(h[0]) | u32::from(h[1]) << 8 | u32::from(h[2]) << 16;
            let last = header & 1 != 0;
            let kind = (header >> 1) & 3;
            let size = (header >> 3) as usize;
            match kind {
                0 => {
                    out.extend_from_slice(
                        input.get(pos..pos + size).ok_or("a raw block ends early")?,
                    );
                    pos += size;
                }
                1 => {
                    let b = *input.get(pos).ok_or("an RLE block ends early")?;
                    out.extend(std::iter::repeat_n(b, size));
                    pos += 1;
                }
                2 => {
                    if size > 128 * 1024 {
                        return Err("a compressed block above 128 KiB".into());
                    }
                    let data = input
                        .get(pos..pos + size)
                        .ok_or("a compressed block ends early")?;
                    block(data, &mut out, frame_start, &mut carry)?;
                    pos += size;
                }
                _ => return Err("a block of the reserved type".into()),
            }
            if out.len() > limit {
                return Err(format!("the data decompresses to more than {limit} bytes"));
            }
            if last {
                break;
            }
        }
        if checksum {
            pos += 4;
        }
    }
    Ok(out)
}

/// The encoder (the L2 recordings are written with it); it reads this file's FSE tables.
#[path = "zstd_enc.rs"]
mod encode;
pub use encode::compress;

#[cfg(test)]
#[path = "zstd_tests.rs"]
mod tests;

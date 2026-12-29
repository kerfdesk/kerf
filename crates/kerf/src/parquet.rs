// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A small reader of Parquet files, enough for the bars a backtest imports: a flat schema of
//! numbers, timestamps and strings, in any number of row groups.
//!
//! What it reads: the footer (Thrift compact protocol), data pages v1 and v2, dictionary pages;
//! the encodings PLAIN, PLAIN_DICTIONARY / RLE_DICTIONARY, RLE (definition levels) and
//! DELTA_BINARY_PACKED; the physical types BOOLEAN, INT32, INT64, INT96 (old timestamps), FLOAT,
//! DOUBLE and BYTE_ARRAY; uncompressed, Snappy, GZIP and ZSTD pages. Nested columns (lists, maps,
//! structs) and the other encodings are refused with what they are, never guessed.

use std::collections::HashMap;
use std::io::Read;

pub const MAGIC: &[u8; 4] = b"PAR1";
/// A page larger than this (decompressed) is refused.
const MAX_PAGE_BYTES: usize = 256 * 1024 * 1024;
/// The most values one column may hold: far more than the bars an import takes. A file says of itself
/// how many there are, and one that lies would be believed until the memory is full.
const MAX_VALUES: usize = 5_000_000;

/// How an integer column's values are times.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeUnit {
    Millis,
    Micros,
    Nanos,
    /// a DATE: days since 1970-01-01
    Days,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Column {
    Int {
        values: Vec<Option<i64>>,
        unit: Option<TimeUnit>,
    },
    Float(Vec<Option<f64>>),
    Text(Vec<Option<String>>),
    Bool(Vec<Option<bool>>),
}

impl Column {
    pub fn len(&self) -> usize {
        match self {
            Column::Int { values, .. } => values.len(),
            Column::Float(v) => v.len(),
            Column::Text(v) => v.len(),
            Column::Bool(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// The columns asked for, by name, with the file's row count.
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub rows: usize,
    /// every column of the file (flat ones), in the file's order
    pub names: Vec<String>,
    pub columns: HashMap<String, Column>,
    pub created_by: Option<String>,
}

// ---- Thrift compact protocol -------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum TValue {
    Bool(bool),
    Int(i64),
    Double(f64),
    Binary(Vec<u8>),
    List(Vec<TValue>),
    Struct(Vec<(i16, TValue)>),
    Map,
}

impl TValue {
    fn field(&self, id: i16) -> Option<&TValue> {
        match self {
            TValue::Struct(fields) => fields.iter().find(|(f, _)| *f == id).map(|(_, v)| v),
            _ => None,
        }
    }

    fn int(&self, id: i16) -> Option<i64> {
        match self.field(id)? {
            TValue::Int(v) => Some(*v),
            _ => None,
        }
    }

    fn text(&self, id: i16) -> Option<String> {
        match self.field(id)? {
            TValue::Binary(b) => Some(String::from_utf8_lossy(b).into_owned()),
            _ => None,
        }
    }

    fn list(&self, id: i16) -> &[TValue] {
        match self.field(id) {
            Some(TValue::List(items)) => items,
            _ => &[],
        }
    }

    fn boolean(&self, id: i16) -> Option<bool> {
        match self.field(id)? {
            TValue::Bool(b) => Some(*b),
            _ => None,
        }
    }
}

struct Thrift<'a> {
    data: &'a [u8],
    pos: usize,
    depth: u32,
}

impl<'a> Thrift<'a> {
    fn new(data: &'a [u8]) -> Self {
        Thrift {
            data,
            pos: 0,
            depth: 0,
        }
    }

    fn byte(&mut self) -> Result<u8, String> {
        let b = *self
            .data
            .get(self.pos)
            .ok_or("the file's metadata ends early")?;
        self.pos += 1;
        Ok(b)
    }

    fn varint(&mut self) -> Result<u64, String> {
        let mut out = 0u64;
        for shift in (0..70).step_by(7) {
            let b = self.byte()?;
            out |= u64::from(b & 0x7f) << shift.min(63);
            if b & 0x80 == 0 {
                return Ok(out);
            }
        }
        Err("a varint in the metadata is too long".into())
    }

    fn zigzag(&mut self) -> Result<i64, String> {
        let v = self.varint()?;
        Ok((v >> 1) as i64 ^ -((v & 1) as i64))
    }

    /// One level deeper: each level is a call of its own, and the calls of a file made for it would end the stack.
    fn deeper(&mut self) -> Result<(), String> {
        self.depth += 1;
        if self.depth > 32 {
            return Err("the metadata nests too deep".into());
        }
        Ok(())
    }

    /// A value in a list or a map, where a yes or no is a byte of its own.
    fn element(&mut self, kind: u8) -> Result<TValue, String> {
        if kind == 1 || kind == 2 {
            return Ok(TValue::Bool(self.byte()? == 1));
        }
        self.value(kind)
    }

    fn value(&mut self, kind: u8) -> Result<TValue, String> {
        Ok(match kind {
            1 => TValue::Bool(true),
            2 => TValue::Bool(false),
            3 => TValue::Int(self.byte()? as i8 as i64),
            4..=6 => TValue::Int(self.zigzag()?),
            7 => {
                let bytes = self
                    .data
                    .get(self.pos..self.pos + 8)
                    .ok_or("the file's metadata ends early")?;
                self.pos += 8;
                TValue::Double(f64::from_le_bytes(bytes.try_into().unwrap_or([0; 8])))
            }
            8 => {
                let len = self.varint()? as usize;
                let bytes = self
                    .data
                    .get(self.pos..self.pos.saturating_add(len))
                    .ok_or("the file's metadata ends early")?;
                self.pos += len;
                TValue::Binary(bytes.to_vec())
            }
            9 | 10 => {
                let header = self.byte()?;
                let size = match header >> 4 {
                    15 => self.varint()? as usize,
                    n => n as usize,
                };
                if size > self.data.len() {
                    return Err("a list in the metadata is longer than the file".into());
                }
                let elem = header & 0x0f;
                self.deeper()?;
                let mut items = Vec::with_capacity(size.min(4096));
                for _ in 0..size {
                    items.push(self.element(elem)?);
                }
                self.depth -= 1;
                TValue::List(items)
            }
            11 => {
                let size = self.varint()? as usize;
                if size > 0 {
                    let kinds = self.byte()?;
                    self.deeper()?;
                    for _ in 0..size {
                        self.element(kinds >> 4)?;
                        self.element(kinds & 0x0f)?;
                    }
                    self.depth -= 1;
                }
                TValue::Map
            }
            12 => self.structure()?,
            other => return Err(format!("unknown Thrift type {other} in the metadata")),
        })
    }

    fn structure(&mut self) -> Result<TValue, String> {
        self.deeper()?;
        let mut fields = Vec::new();
        let mut last: i16 = 0;
        loop {
            let header = self.byte()?;
            if header == 0 {
                break;
            }
            let delta = header >> 4;
            let id = if delta == 0 {
                self.zigzag()? as i16
            } else {
                last.wrapping_add(i16::from(delta))
            };
            last = id;
            let value = self.value(header & 0x0f)?;
            fields.push((id, value));
        }
        self.depth -= 1;
        Ok(TValue::Struct(fields))
    }
}

fn read_struct(data: &[u8]) -> Result<(TValue, usize), String> {
    let mut t = Thrift::new(data);
    let v = t.structure()?;
    Ok((v, t.pos))
}

// ---- compression -------------------------------------------------------------------------

/// A Snappy block (raw format, as Parquet stores pages).
pub fn snappy_decompress(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut pos = 0usize;
    let mut len = 0usize;
    for shift in (0..35).step_by(7) {
        let b = *input.get(pos).ok_or("a Snappy page ends early")?;
        pos += 1;
        len |= usize::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            break;
        }
    }
    if len > MAX_PAGE_BYTES {
        return Err("a page is larger than 256 MiB".into());
    }
    let mut out: Vec<u8> = Vec::with_capacity(len);
    let take = |pos: &mut usize, n: usize| -> Result<&[u8], String> {
        let s = input
            .get(*pos..*pos + n)
            .ok_or("a Snappy page ends early")?;
        *pos += n;
        Ok(s)
    };
    while pos < input.len() {
        let tag = input[pos];
        pos += 1;
        let (copy_len, offset) = match tag & 3 {
            0 => {
                let mut n = usize::from(tag >> 2) + 1;
                if n > 60 {
                    let extra = n - 60;
                    let bytes = take(&mut pos, extra)?;
                    n = bytes
                        .iter()
                        .rev()
                        .fold(0usize, |acc, b| (acc << 8) | usize::from(*b))
                        + 1;
                }
                out.extend_from_slice(take(&mut pos, n)?);
                continue;
            }
            1 => {
                let b = take(&mut pos, 1)?[0];
                (
                    4 + usize::from((tag >> 2) & 7),
                    (usize::from(tag >> 5) << 8) | usize::from(b),
                )
            }
            2 => {
                let b = take(&mut pos, 2)?;
                (
                    usize::from(tag >> 2) + 1,
                    usize::from(u16::from_le_bytes([b[0], b[1]])),
                )
            }
            _ => {
                let b = take(&mut pos, 4)?;
                (
                    usize::from(tag >> 2) + 1,
                    u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize,
                )
            }
        };
        if offset == 0 || offset > out.len() {
            return Err("a Snappy copy points outside the page".into());
        }
        let start = out.len() - offset;
        for i in 0..copy_len {
            let b = out[start + i];
            out.push(b);
        }
        if out.len() > len {
            return Err("a Snappy page is longer than it said".into());
        }
    }
    if out.len() != len {
        return Err("a Snappy page is shorter than it said".into());
    }
    Ok(out)
}

fn decompress(codec: i64, data: &[u8], size: usize) -> Result<Vec<u8>, String> {
    if size > MAX_PAGE_BYTES {
        return Err("a page is larger than 256 MiB".into());
    }
    match codec {
        0 => Ok(data.to_vec()),
        1 => snappy_decompress(data),
        2 => {
            let mut out = Vec::with_capacity(size);
            flate2::read::MultiGzDecoder::new(data)
                .take(size as u64 + 1)
                .read_to_end(&mut out)
                .map_err(|e| format!("a GZIP page could not be read: {e}"))?;
            if out.len() > size {
                return Err("a GZIP page is longer than it said".into());
            }
            Ok(out)
        }
        6 => crate::zstd::decompress(data, MAX_PAGE_BYTES)
            .map_err(|e| format!("a ZSTD page could not be read: {e}")),
        3 => Err(
            "LZO pages are not read: save the file with ZSTD, Snappy, GZIP or no compression"
                .into(),
        ),
        4 => Err(
            "Brotli pages are not read: save the file with ZSTD, Snappy, GZIP or no compression"
                .into(),
        ),
        5 | 7 => Err(
            "LZ4 pages are not read: save the file with ZSTD, Snappy, GZIP or no compression"
                .into(),
        ),
        other => Err(format!("unknown compression {other}")),
    }
}

// ---- encodings ---------------------------------------------------------------------------

/// The RLE / bit-packed hybrid of `count` values of `width` bits.
fn rle_hybrid(data: &[u8], width: u32, count: usize) -> Result<Vec<u32>, String> {
    if width > 32 {
        return Err("a bit width above 32".into());
    }
    let mut out = Vec::with_capacity(count);
    let mut pos = 0usize;
    let bytes_per = width.div_ceil(8) as usize;
    while out.len() < count {
        let mut header = 0u64;
        for shift in (0..64).step_by(7) {
            let b = *data.get(pos).ok_or("an RLE run ends early")?;
            pos += 1;
            header |= u64::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                break;
            }
        }
        if header & 1 == 0 {
            let run = (header >> 1) as usize;
            let raw = data
                .get(pos..pos + bytes_per)
                .ok_or("an RLE run ends early")?;
            pos += bytes_per;
            let value = raw
                .iter()
                .rev()
                .fold(0u32, |acc, b| (acc << 8) | u32::from(*b));
            let n = run.min(count - out.len());
            out.extend(std::iter::repeat_n(value, n));
            if run == 0 {
                return Err("an empty RLE run".into());
            }
        } else {
            let groups = (header >> 1) as usize;
            let nbytes = groups.saturating_mul(width as usize);
            let raw = data
                .get(pos..pos.saturating_add(nbytes))
                .ok_or("a bit-packed run ends early")?;
            pos += nbytes;
            let total = groups.saturating_mul(8);
            let mask: u64 = if width == 32 {
                u32::MAX as u64
            } else {
                (1u64 << width) - 1
            };
            for i in 0..total {
                if out.len() >= count {
                    break;
                }
                let bit = i * width as usize;
                let mut v: u64 = 0;
                for k in 0..((width as usize + (bit % 8)).div_ceil(8)) {
                    v |= u64::from(*raw.get(bit / 8 + k).unwrap_or(&0)) << (8 * k);
                }
                out.push(((v >> (bit % 8)) & mask) as u32);
            }
            if groups == 0 {
                return Err("an empty bit-packed run".into());
            }
        }
    }
    Ok(out)
}

fn uleb(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut out = 0u64;
    for shift in (0..70).step_by(7) {
        let b = *data
            .get(*pos)
            .ok_or("a DELTA_BINARY_PACKED block ends early")?;
        *pos += 1;
        out |= u64::from(b & 0x7f) << shift.min(63);
        if b & 0x80 == 0 {
            return Ok(out);
        }
    }
    Err("a varint is too long".into())
}

/// DELTA_BINARY_PACKED integers.
fn delta_binary(data: &[u8], count: usize) -> Result<Vec<i64>, String> {
    let mut pos = 0;
    let block = uleb(data, &mut pos)? as usize;
    let minis = uleb(data, &mut pos)? as usize;
    let total = uleb(data, &mut pos)? as usize;
    let zz = uleb(data, &mut pos)?;
    let first = (zz >> 1) as i64 ^ -((zz & 1) as i64);
    if minis == 0 || block == 0 || !block.is_multiple_of(minis) || !block.is_multiple_of(128) {
        return Err("a DELTA_BINARY_PACKED header that does not add up".into());
    }
    let per_mini = block / minis;
    let mut out = Vec::with_capacity(total.min(count));
    out.push(first);
    let mut last = first;
    while out.len() < total.min(count) {
        let zz = uleb(data, &mut pos)?;
        let min_delta = (zz >> 1) as i64 ^ -((zz & 1) as i64);
        let widths = data
            .get(pos..pos.saturating_add(minis))
            .ok_or("a DELTA block ends early")?
            .to_vec();
        pos += minis;
        for width in widths {
            if out.len() >= total.min(count) {
                break;
            }
            let width = u32::from(width);
            if width > 64 {
                return Err("a delta bit width above 64".into());
            }
            let nbytes = per_mini.saturating_mul(width as usize) / 8;
            let raw = data
                .get(pos..pos.saturating_add(nbytes))
                .ok_or("a DELTA miniblock ends early")?;
            pos += nbytes;
            for i in 0..per_mini {
                if out.len() >= total.min(count) {
                    break;
                }
                let delta = if width == 0 {
                    0u64
                } else {
                    let bit = i * width as usize;
                    let mut v: u128 = 0;
                    for k in 0..((width as usize + bit % 8).div_ceil(8)) {
                        v |= u128::from(*raw.get(bit / 8 + k).unwrap_or(&0)) << (8 * k);
                    }
                    let mask: u128 = if width == 64 {
                        u64::MAX as u128
                    } else {
                        (1u128 << width) - 1
                    };
                    ((v >> (bit % 8)) & mask) as u64
                };
                last = last.wrapping_add(min_delta).wrapping_add(delta as i64);
                out.push(last);
            }
        }
    }
    Ok(out)
}

// ---- schema and values -------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Leaf {
    name: String,
    physical: i64,
    optional: bool,
    unit: Option<TimeUnit>,
}

fn time_unit(element: &TValue) -> Option<TimeUnit> {
    if let Some(logical) = element.field(10) {
        if let Some(ts) = logical.field(8) {
            let unit = ts.field(2)?;
            return if unit.field(1).is_some() {
                Some(TimeUnit::Millis)
            } else if unit.field(2).is_some() {
                Some(TimeUnit::Micros)
            } else if unit.field(3).is_some() {
                Some(TimeUnit::Nanos)
            } else {
                None
            };
        }
        if logical.field(6).is_some() {
            return Some(TimeUnit::Days);
        }
    }
    match element.int(6) {
        Some(9) => Some(TimeUnit::Millis),
        Some(10) => Some(TimeUnit::Micros),
        Some(6) => Some(TimeUnit::Days),
        _ => None,
    }
}

/// The flat columns of the schema; a nested one is refused.
fn leaves(schema: &[TValue]) -> Result<Vec<Leaf>, String> {
    let mut out = Vec::new();
    for element in schema.iter().skip(1) {
        let name = element.text(4).unwrap_or_default();
        if element.int(5).unwrap_or(0) > 0 {
            return Err(format!(
                "column '{name}' is nested (a list, map or struct): only flat columns are read"
            ));
        }
        let repetition = element.int(3).unwrap_or(0);
        if repetition == 2 {
            return Err(format!(
                "column '{name}' repeats: only flat columns are read"
            ));
        }
        let physical = element.int(1).unwrap_or(-1);
        out.push(Leaf {
            unit: if physical == 3 {
                Some(TimeUnit::Nanos)
            } else {
                time_unit(element)
            },
            name,
            physical,
            optional: repetition == 1,
        });
    }
    Ok(out)
}

/// The values of one page (PLAIN), `count` of them.
fn plain(leaf: &Leaf, data: &[u8], count: usize) -> Result<Column, String> {
    let need = |n: usize| -> Result<(), String> {
        if data.len() < n {
            Err(format!("column '{}': a page ends early", leaf.name))
        } else {
            Ok(())
        }
    };
    Ok(match leaf.physical {
        0 => {
            need(count.div_ceil(8))?;
            Column::Bool(
                (0..count)
                    .map(|i| Some(data[i / 8] >> (i % 8) & 1 == 1))
                    .collect(),
            )
        }
        1 => {
            need(count * 4)?;
            Column::Int {
                values: data
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .take(count)
                    .map(|c| Some(i64::from(i32::from_le_bytes(*c))))
                    .collect(),
                unit: leaf.unit,
            }
        }
        2 => {
            need(count * 8)?;
            Column::Int {
                values: data
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .take(count)
                    .map(|c| Some(i64::from_le_bytes(*c)))
                    .collect(),
                unit: leaf.unit,
            }
        }
        3 => {
            need(count * 12)?;
            Column::Int {
                values: data
                    .as_chunks::<12>()
                    .0
                    .iter()
                    .take(count)
                    .map(|c| {
                        let nanos = i64::from_le_bytes(c[..8].try_into().unwrap_or([0; 8]));
                        let day = i64::from(i32::from_le_bytes([c[8], c[9], c[10], c[11]]));
                        // Julian day 2440588 is 1970-01-01
                        let day = (day - 2_440_588).saturating_mul(86_400_000_000_000);
                        Some(day.saturating_add(nanos))
                    })
                    .collect(),
                unit: Some(TimeUnit::Nanos),
            }
        }
        4 => {
            need(count * 4)?;
            Column::Float(
                data.as_chunks::<4>()
                    .0
                    .iter()
                    .take(count)
                    .map(|c| Some(f64::from(f32::from_le_bytes(*c))))
                    .collect(),
            )
        }
        5 => {
            need(count * 8)?;
            Column::Float(
                data.as_chunks::<8>()
                    .0
                    .iter()
                    .take(count)
                    .map(|c| Some(f64::from_le_bytes(*c)))
                    .collect(),
            )
        }
        6 => {
            let mut values = Vec::with_capacity(count);
            let mut pos = 0usize;
            for _ in 0..count {
                let len_bytes = data
                    .get(pos..pos + 4)
                    .ok_or_else(|| format!("column '{}': a page ends early", leaf.name))?;
                let len = u32::from_le_bytes(len_bytes.try_into().unwrap_or([0; 4])) as usize;
                pos += 4;
                let bytes = data
                    .get(pos..pos + len)
                    .ok_or_else(|| format!("column '{}': a page ends early", leaf.name))?;
                pos += len;
                values.push(Some(String::from_utf8_lossy(bytes).into_owned()));
            }
            Column::Text(values)
        }
        7 => {
            return Err(format!(
                "column '{}' is a fixed-length byte array (a decimal?): not read",
                leaf.name
            ))
        }
        other => return Err(format!("column '{}': unknown type {other}", leaf.name)),
    })
}

fn pick(dict: &Column, indices: &[u32]) -> Result<Column, String> {
    let get = |len: usize, i: u32| -> Result<usize, String> {
        let i = i as usize;
        if i < len {
            Ok(i)
        } else {
            Err("a dictionary index outside the dictionary".into())
        }
    };
    Ok(match dict {
        Column::Int { values, unit } => Column::Int {
            values: indices
                .iter()
                .map(|i| get(values.len(), *i).map(|i| values[i]))
                .collect::<Result<_, _>>()?,
            unit: *unit,
        },
        Column::Float(values) => Column::Float(
            indices
                .iter()
                .map(|i| get(values.len(), *i).map(|i| values[i]))
                .collect::<Result<_, _>>()?,
        ),
        Column::Text(values) => {
            // (a long text of the dictionary, named by every value, is a copy for each)
            let mut bytes = 0usize;
            let mut out = Vec::with_capacity(indices.len());
            for i in indices {
                let value = &values[get(values.len(), *i)?];
                bytes += value.as_ref().map_or(0, String::len);
                if bytes > MAX_PAGE_BYTES {
                    return Err("a page is larger than 256 MiB".into());
                }
                out.push(value.clone());
            }
            Column::Text(out)
        }
        Column::Bool(values) => Column::Bool(
            indices
                .iter()
                .map(|i| get(values.len(), *i).map(|i| values[i]))
                .collect::<Result<_, _>>()?,
        ),
    })
}

/// Spreads `present` values over the rows whose definition level says they are there.
fn with_nulls(present: Column, defined: &[bool]) -> Result<Column, String> {
    fn spread<T: Clone>(
        values: Vec<Option<T>>,
        defined: &[bool],
    ) -> Result<Vec<Option<T>>, String> {
        let mut it = values.into_iter();
        defined
            .iter()
            .map(|d| {
                if *d {
                    it.next()
                        .ok_or_else(|| "fewer values than the levels say".to_string())
                } else {
                    Ok(None)
                }
            })
            .collect()
    }
    Ok(match present {
        Column::Int { values, unit } => Column::Int {
            values: spread(values, defined)?,
            unit,
        },
        Column::Float(v) => Column::Float(spread(v, defined)?),
        Column::Text(v) => Column::Text(spread(v, defined)?),
        Column::Bool(v) => Column::Bool(spread(v, defined)?),
    })
}

fn append(into: &mut Option<Column>, more: Column) {
    match (into.as_mut(), more) {
        (None, more) => *into = Some(more),
        (Some(Column::Int { values, .. }), Column::Int { values: m, .. }) => values.extend(m),
        (Some(Column::Float(v)), Column::Float(m)) => v.extend(m),
        (Some(Column::Text(v)), Column::Text(m)) => v.extend(m),
        (Some(Column::Bool(v)), Column::Bool(m)) => v.extend(m),
        _ => {}
    }
}

/// What a column has taken of what it may: its values, and the bytes of its texts.
#[derive(Default, Clone, Copy)]
struct Taken {
    values: usize,
    bytes: usize,
}

impl Taken {
    /// How many values a page says it holds, when the column may hold them.
    fn values(&mut self, said: Option<i64>, name: &str) -> Result<usize, String> {
        let n = said.unwrap_or(0).max(0) as usize;
        self.values = self.values.saturating_add(n);
        if self.values > MAX_VALUES {
            return Err(format!(
                "column '{name}' holds more than {MAX_VALUES} values"
            ));
        }
        Ok(n)
    }

    fn texts(&mut self, column: &Column, name: &str) -> Result<(), String> {
        if let Column::Text(values) = column {
            self.bytes += values.iter().flatten().map(String::len).sum::<usize>();
        }
        if self.bytes > MAX_PAGE_BYTES {
            return Err(format!("column '{name}' is larger than 256 MiB"));
        }
        Ok(())
    }
}

/// Reads one column chunk.
fn read_chunk(
    file: &[u8],
    leaf: &Leaf,
    meta: &TValue,
    taken: &mut Taken,
) -> Result<Column, String> {
    let codec = meta.int(4).unwrap_or(0);
    let total = meta.int(5).unwrap_or(0).max(0) as usize;
    let start = match (meta.int(11), meta.int(9)) {
        (Some(d), Some(p)) if d > 0 && d < p => d,
        (_, Some(p)) => p,
        _ => return Err(format!("column '{}' has no data page offset", leaf.name)),
    } as usize;
    let mut pos = start;
    let mut dict: Option<Column> = None;
    let mut out: Option<Column> = None;
    let mut read = 0usize;
    while read < total {
        let (header, used) = read_struct(file.get(pos..).ok_or("a page outside the file")?)?;
        pos += used;
        let kind = header.int(1).unwrap_or(-1);
        let size = header.int(2).unwrap_or(0).max(0) as usize;
        let compressed = header.int(3).unwrap_or(0).max(0) as usize;
        let body = file.get(pos..pos + compressed).ok_or_else(|| {
            format!(
                "column '{}': a page runs past the end of the file",
                leaf.name
            )
        })?;
        pos += compressed;
        match kind {
            2 => {
                let dh = header
                    .field(7)
                    .ok_or("a dictionary page without its header")?;
                let n = Taken::default().values(dh.int(1), &leaf.name)?;
                let data = decompress(codec, body, size)?;
                dict = Some(plain(leaf, &data, n)?);
            }
            0 | 3 => {
                let v2 = kind == 3;
                let dh = header
                    .field(if v2 { 8 } else { 5 })
                    .ok_or("a data page without its header")?;
                let n = taken.values(dh.int(1), &leaf.name)?;
                let encoding = dh.int(if v2 { 4 } else { 2 }).unwrap_or(0);
                let (defs, values): (Vec<bool>, Vec<u8>) = if v2 {
                    let def_len = dh.int(5).unwrap_or(0).max(0) as usize;
                    let rep_len = dh.int(6).unwrap_or(0).max(0) as usize;
                    let levels = body.get(..rep_len + def_len).ok_or("a page ends early")?;
                    let defs = if leaf.optional {
                        rle_hybrid(&levels[rep_len..], 1, n)?
                            .into_iter()
                            .map(|d| d == 1)
                            .collect()
                    } else {
                        vec![true; n]
                    };
                    let rest = &body[rep_len + def_len..];
                    let is_compressed = dh.boolean(7).unwrap_or(true);
                    let values = if is_compressed && codec != 0 {
                        decompress(codec, rest, size.saturating_sub(rep_len + def_len))?
                    } else {
                        rest.to_vec()
                    };
                    (defs, values)
                } else {
                    let data = decompress(codec, body, size)?;
                    if leaf.optional {
                        let len_bytes = data.get(..4).ok_or("a page ends early")?;
                        let len =
                            u32::from_le_bytes(len_bytes.try_into().unwrap_or([0; 4])) as usize;
                        let levels = data.get(4..4 + len).ok_or("a page ends early")?;
                        let defs = rle_hybrid(levels, 1, n)?
                            .into_iter()
                            .map(|d| d == 1)
                            .collect();
                        (defs, data[4 + len..].to_vec())
                    } else {
                        (vec![true; n], data)
                    }
                };
                let present = defs.iter().filter(|d| **d).count();
                let column = match encoding {
                    0 => plain(leaf, &values, present)?,
                    2 | 8 => {
                        let dict = dict.as_ref().ok_or_else(|| {
                            format!(
                                "column '{}': dictionary indices without a dictionary",
                                leaf.name
                            )
                        })?;
                        let width = u32::from(*values.first().unwrap_or(&0));
                        let indices = if present == 0 {
                            Vec::new()
                        } else {
                            rle_hybrid(values.get(1..).unwrap_or(&[]), width, present)?
                        };
                        pick(dict, &indices)?
                    }
                    5 if matches!(leaf.physical, 1 | 2) => Column::Int {
                        values: delta_binary(&values, present)?
                            .into_iter()
                            .map(Some)
                            .collect(),
                        unit: leaf.unit,
                    },
                    other => {
                        let name = match other {
                            6 => "DELTA_LENGTH_BYTE_ARRAY",
                            7 => "DELTA_BYTE_ARRAY",
                            9 => "BYTE_STREAM_SPLIT",
                            5 => "DELTA_BINARY_PACKED on a non-integer column",
                            _ => "an unknown encoding",
                        };
                        return Err(format!("column '{}' uses {name}: not read", leaf.name));
                    }
                };
                if column.len() < present {
                    return Err(format!(
                        "column '{}': a page holds fewer values than it says",
                        leaf.name
                    ));
                }
                taken.texts(&column, &leaf.name)?;
                append(
                    &mut out,
                    if leaf.optional {
                        with_nulls(column, &defs)?
                    } else {
                        column
                    },
                );
                read += n;
            }
            _ => {}
        }
    }
    out.ok_or_else(|| format!("column '{}' has no data", leaf.name))
}

/// Reads the columns named in `wanted` (all flat columns when it is empty).
pub fn read(file: &[u8], wanted: &[&str]) -> Result<Table, String> {
    if file.len() < 12 || &file[..4] != MAGIC || &file[file.len() - 4..] != MAGIC {
        return Err("not a Parquet file (no PAR1 at both ends)".into());
    }
    let footer_len = u32::from_le_bytes(
        file[file.len() - 8..file.len() - 4]
            .try_into()
            .unwrap_or([0; 4]),
    ) as usize;
    let footer_start = file
        .len()
        .checked_sub(8 + footer_len)
        .filter(|s| *s >= 4)
        .ok_or("the Parquet footer is longer than the file")?;
    let (meta, _) = read_struct(&file[footer_start..file.len() - 8])?;
    let rows = meta.int(3).unwrap_or(0).max(0) as usize;
    let leaves = leaves(meta.list(2))?;
    let names: Vec<String> = leaves.iter().map(|l| l.name.clone()).collect();
    let mut columns: HashMap<String, Column> = HashMap::new();
    let mut taken = vec![Taken::default(); leaves.len()];
    for group in meta.list(4) {
        for (i, chunk) in group.list(1).iter().enumerate() {
            let Some(leaf) = leaves.get(i) else { continue };
            if !wanted.is_empty() && !wanted.iter().any(|w| w.eq_ignore_ascii_case(&leaf.name)) {
                continue;
            }
            if chunk.text(1).is_some() {
                return Err("the file points to column data in other files: not read".into());
            }
            let meta = chunk.field(3).ok_or("a column chunk without metadata")?;
            let column = read_chunk(file, leaf, meta, &mut taken[i])?;
            let mut slot = columns.remove(&leaf.name);
            append(&mut slot, column);
            if let Some(c) = slot {
                columns.insert(leaf.name.clone(), c);
            }
        }
    }
    Ok(Table {
        rows,
        names,
        columns,
        created_by: meta.text(6),
    })
}

#[cfg(test)]
#[path = "parquet_tests.rs"]
mod tests;

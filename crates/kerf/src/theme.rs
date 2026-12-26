// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's look as a text file: `kerf-theme.toml` next to the config.
//!
//! The file is untrusted text that ends up styling a trading desk, so this module is the security
//! boundary: whatever the page applies went through [`parse_text`] (or [`parse_json`], for a theme
//! the page sends) first. A value is a colour of 3, 6 or 8 hex digits, a number inside fixed
//! bounds, a flag, a font name made of letters, digits, spaces and hyphens, or a plain file name
//! of an image that exists in the config folder. Nothing else gets through, and nothing from the
//! file is ever handed on as CSS text, a URL or a path. A value that fails is left out and
//! reported; a file that is not TOML at all keeps the last good theme.
//!
//! * [`Watcher`] looks at the file about once a second (modification time and length), off the
//!   core's thread when a runtime is there (`core_theme.rs`), and answers a change with the
//!   `{"t":"theme", ...}` message every page applies. A save in two steps (truncate, then write)
//!   is looked at again after [`RETRY_MS`] before anything is reported.
//! * [`save`] and [`reset`] are the page's way to write the file: the same validator, an atomic
//!   write, the previous file kept as `kerf-theme.toml.bak`.
//! * [`load_background`] reads the background image for the desk-page route that serves it.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

pub const THEME_FILE: &str = "kerf-theme.toml";
pub const BACKUP_FILE: &str = "kerf-theme.toml.bak";
/// The largest theme file read, in bytes.
pub const MAX_FILE_BYTES: u64 = 64 * 1024;
/// The largest background image served, in bytes.
pub const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
/// Names a `[colors]` or `[chart]` section may hold.
pub const MAX_NAMES: usize = 128;
/// Characters of a token name.
pub const MAX_NAME_CHARS: usize = 40;
/// Characters of `name` and `author`.
pub const MAX_LABEL_CHARS: usize = 60;
/// Font names in one family list, and characters of one.
pub const MAX_FAMILY_NAMES: usize = 4;
pub const MAX_FONT_NAME_CHARS: usize = 40;
/// Characters of a background image's file name.
pub const MAX_IMAGE_NAME_CHARS: usize = 100;
/// Problems listed; the rest are counted in one line.
pub const MAX_PROBLEMS: usize = 40;
/// Characters of a value quoted in a problem.
const CLIP_CHARS: usize = 40;

/// How often the file is looked at.
pub const CHECK_EVERY_MS: u64 = 1_000;
/// How long a file that is empty or does not read waits for its second look.
pub const RETRY_MS: u64 = 150;
/// A look that did not come back in this long is given up (its thread died): another may start.
const STUCK_MS: u64 = 10_000;

// Bounds of the numbers.
pub const SIZE_PX: (f64, f64) = (9.0, 20.0);
pub const WEIGHTS: [u16; 6] = [300, 400, 500, 600, 700, 800];
pub const RADIUS_PX: (f64, f64) = (0.0, 16.0);
pub const GAP_PX: (f64, f64) = (0.0, 16.0);
pub const BORDER_PX: (f64, f64) = (0.0, 3.0);
pub const OPACITY: (f64, f64) = (0.5, 1.0);
pub const DIM: (f64, f64) = (0.0, 0.95);
pub const BLUR_PX: (f64, f64) = (0.0, 24.0);

/// The generic families a font list may end with.
pub const GENERIC_FAMILIES: [&str; 3] = ["monospace", "sans-serif", "system-ui"];

// ------------------------------------------------------------------------------------------
// The validated theme
// ------------------------------------------------------------------------------------------

/// What survived validation: the wire form of the theme (`serde_json::to_value`) and what the
/// page applies. Every key is optional; an empty theme is the default look.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Theme {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// token name -> `#rrggbb` or `#rrggbbaa`; the names are the page's (`ui/src/theme/tokens.css`)
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub chart: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "is_default")]
    pub fonts: Fonts,
    #[serde(skip_serializing_if = "is_default")]
    pub shape: Shape,
    #[serde(skip_serializing_if = "is_default")]
    pub borders: Borders,
    #[serde(skip_serializing_if = "is_default")]
    pub panels: Panels,
    #[serde(skip_serializing_if = "is_default")]
    pub background: Background,
    #[serde(skip_serializing_if = "is_default")]
    pub effects: Effects,
}

fn is_default<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Fonts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub numbers: Option<Font>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<Font>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headings: Option<Font>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Font {
    /// plain names, in order of preference; the page quotes each one that is not a generic word
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_px: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weight: Option<u16>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Shape {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radius_card_px: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radius_control_px: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gap_px: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Borders {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width_px: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gradient: Option<[String; 2]>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Panels {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Background {
    /// a file name in the config folder; the page loads it from `GET /api/theme/background`
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dim: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blur_px: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Effects {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animations: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_flash: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// the value was left out
    Error,
    /// nothing was left out that the desk knows of (an unknown key, a name shortened)
    Warning,
}

/// One thing wrong in the file, in words for the person. `value` is what was written, shortened
/// and with control characters taken out; the page draws it as text.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Problem {
    pub level: Level,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// `section.key` (`colors.bid`), or empty for the file as a whole
    pub key: String,
    pub value: String,
    pub why: String,
}

impl Problem {
    fn whole_file(why: String, line: Option<u32>) -> Problem {
        Problem {
            level: Level::Error,
            line,
            key: String::new(),
            value: String::new(),
            why,
        }
    }
}

/// A file that was read: what is in it, and what is wrong.
#[derive(Debug, Clone, PartialEq)]
pub struct Parsed {
    pub theme: Theme,
    pub problems: Vec<Problem>,
    /// the background image the text names when the name is a plain one (the file may be missing):
    /// the watcher looks at that file's size and time too
    pub image_named: Option<String>,
}

// ------------------------------------------------------------------------------------------
// Reading the text into a tree that remembers where each value was
// ------------------------------------------------------------------------------------------

/// A TOML (or JSON) value, in file order. Dates and anything else a key never takes are `Other`.
#[derive(Debug, Clone)]
enum Node {
    Table(Vec<Entry>),
    List(Vec<Entry>),
    Str(String),
    Int(i64),
    Float(f64),
    Bool(bool),
    Other(&'static str),
}

#[derive(Debug, Clone)]
struct Entry {
    key: String,
    node: Node,
}

/// The key toml's deserializer gives a date.
const DATETIME_KEY: &str = "$__toml_private_datetime";

impl<'de> serde::Deserialize<'de> for Node {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(NodeVisitor)
    }
}

struct NodeVisitor;

impl<'de> serde::de::Visitor<'de> for NodeVisitor {
    type Value = Node;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a TOML value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Node, E> {
        Ok(Node::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Node, E> {
        Ok(Node::Int(value))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Node, E> {
        Ok(match i64::try_from(value) {
            Ok(number) => Node::Int(number),
            Err(_) => Node::Float(value as f64),
        })
    }

    fn visit_f64<E>(self, value: f64) -> Result<Node, E> {
        Ok(Node::Float(value))
    }

    fn visit_str<E>(self, value: &str) -> Result<Node, E> {
        Ok(Node::Str(value.to_string()))
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Node, A::Error> {
        let mut items = Vec::new();
        while let Some(node) = seq.next_element::<Node>()? {
            items.push(Entry {
                key: String::new(),
                node,
            });
        }
        Ok(Node::List(items))
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Node, A::Error> {
        let mut entries = Vec::new();
        let mut date = false;
        while let Some(key) = map.next_key::<String>()? {
            if key == DATETIME_KEY {
                map.next_value::<serde::de::IgnoredAny>()?;
                date = true;
                continue;
            }
            let node = map.next_value::<Node>()?;
            entries.push(Entry { key, node });
        }
        Ok(if date {
            Node::Other("a date")
        } else {
            Node::Table(entries)
        })
    }
}

/// How deep a posted theme may nest before it is refused (a theme has three levels).
const MAX_JSON_DEPTH: usize = 8;

fn from_json(value: &Value, depth: usize) -> Node {
    if depth > MAX_JSON_DEPTH {
        return Node::Other("a value nested too deep");
    }
    let entry = |key: &str, value: &Value| Entry {
        key: key.to_string(),
        node: from_json(value, depth + 1),
    };
    match value {
        Value::Null => Node::Other("null"),
        Value::Bool(flag) => Node::Bool(*flag),
        Value::Number(number) => match number.as_i64() {
            Some(int) => Node::Int(int),
            None => Node::Float(number.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(text) => Node::Str(text.clone()),
        Value::Array(items) => Node::List(items.iter().map(|item| entry("", item)).collect()),
        Value::Object(map) => Node::Table(map.iter().map(|(key, item)| entry(key, item)).collect()),
    }
}

// ------------------------------------------------------------------------------------------
// Words about a value
// ------------------------------------------------------------------------------------------

/// Characters of the Unicode "format" category (and the line and paragraph separators) that can
/// reorder or hide text: they never stay in a string the page draws.
fn is_format_char(c: char) -> bool {
    matches!(c,
        '\u{00ad}' | '\u{0600}'..='\u{0605}' | '\u{061c}' | '\u{06dd}' | '\u{070f}' | '\u{08e2}'
        | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}'
        | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{1bca0}'..='\u{1bca3}'
        | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}')
}

/// `text` without control and format characters.
fn clean(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control() && !is_format_char(*c))
        .collect()
}

/// `text` cleaned and cut to `max` characters (an ellipsis marks a cut).
fn clip(text: &str, max: usize) -> String {
    let cleaned = clean(text);
    if cleaned.chars().count() <= max {
        return cleaned;
    }
    let mut cut: String = cleaned.chars().take(max).collect();
    cut.push('\u{2026}');
    cut
}

/// How a value reads in a problem.
fn show(node: &Node) -> String {
    match node {
        Node::Str(text) => clip(text, CLIP_CHARS),
        Node::Int(number) => number.to_string(),
        Node::Float(number) => number.to_string(),
        Node::Bool(flag) => flag.to_string(),
        Node::Table(_) => "a table".into(),
        Node::List(_) => "a list".into(),
        Node::Other(what) => (*what).into(),
    }
}

/// A colour of 3, 6 or 8 hex digits behind a `#`, written as 6 or 8 lower-case digits.
pub fn colour(text: &str) -> Option<String> {
    let digits = text.trim().strip_prefix('#')?;
    if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let digits = digits.to_ascii_lowercase();
    match digits.len() {
        3 => Some(format!(
            "#{}",
            digits.chars().flat_map(|c| [c, c]).collect::<String>()
        )),
        6 | 8 => Some(format!("#{digits}")),
        _ => None,
    }
}

/// A token name: `[a-z][a-z0-9-]{0,39}`.
pub fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_NAME_CHARS
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// A name of a font: letters, digits, spaces and hyphens, starting with a letter or a digit.
/// Words CSS reads as something else are refused, so a name can never act as a keyword.
fn font_name(name: &str) -> Result<String, &'static str> {
    if name.is_empty() {
        return Err("a font name is empty");
    }
    if name.chars().count() > MAX_FONT_NAME_CHARS {
        return Err("a font name is at most 40 characters");
    }
    let mut chars = name.chars();
    let first_ok = chars.next().is_some_and(char::is_alphanumeric);
    if !first_ok
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || c == ' ' || c == '-')
    {
        return Err("a font name is made of letters, digits, spaces and hyphens");
    }
    let lower = name.to_lowercase();
    if GENERIC_FAMILIES.contains(&lower.as_str()) {
        return Ok(lower);
    }
    const KEYWORDS: [&str; 17] = [
        "inherit",
        "initial",
        "unset",
        "revert",
        "revert-layer",
        "default",
        "serif",
        "cursive",
        "fantasy",
        "math",
        "emoji",
        "fangsong",
        "ui-serif",
        "ui-sans-serif",
        "ui-monospace",
        "ui-rounded",
        "none",
    ];
    if KEYWORDS.contains(&lower.as_str()) {
        return Err("that word is not a font name here; name a font, or use monospace, sans-serif or system-ui");
    }
    Ok(name.to_string())
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

// ------------------------------------------------------------------------------------------
// The background image
// ------------------------------------------------------------------------------------------

/// What an image's extension says it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Png,
    Jpeg,
    Webp,
}

impl ImageKind {
    /// The content type the image is served with, whatever the bytes say.
    pub fn content_type(self) -> &'static str {
        match self {
            ImageKind::Png => "image/png",
            ImageKind::Jpeg => "image/jpeg",
            ImageKind::Webp => "image/webp",
        }
    }

    /// Whether the first bytes are those of this kind of file.
    fn matches(self, head: &[u8]) -> bool {
        match self {
            ImageKind::Png => head.starts_with(b"\x89PNG\r\n\x1a\n"),
            ImageKind::Jpeg => head.starts_with(&[0xff, 0xd8, 0xff]),
            ImageKind::Webp => head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP",
        }
    }
}

/// The name of an image: a plain file name, no folder, no drive, no stream, no `..`, one of the
/// three extensions. This looks at the text only.
fn image_name(name: &str) -> Result<ImageKind, &'static str> {
    if name.is_empty() || name.chars().count() > MAX_IMAGE_NAME_CHARS {
        return Err("an image name is 1 to 100 characters");
    }
    if name.contains(['/', '\\']) || name.contains(':') {
        return Err("give the file's name only: the image sits in the config folder itself");
    }
    if name.starts_with('.') || name.contains("..") || name.ends_with('.') || name.ends_with(' ') {
        return Err("that is not a plain file name");
    }
    if !name
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
    {
        return Err(
            "a file name is made of letters, digits, spaces, hyphens, underscores and dots",
        );
    }
    let (stem, extension) = name.rsplit_once('.').ok_or("the file needs an extension")?;
    let kind = match extension.to_ascii_lowercase().as_str() {
        "png" => ImageKind::Png,
        "jpg" | "jpeg" => ImageKind::Jpeg,
        "webp" => ImageKind::Webp,
        _ => return Err("the image is a png, jpg, jpeg or webp file"),
    };
    // Windows opens these names as devices whatever the extension
    let device = stem.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(
        device.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (device.len() == 4
        && (device.starts_with("COM") || device.starts_with("LPT"))
        && device.as_bytes()[3].is_ascii_digit());
    if reserved {
        return Err("that name is reserved by the system");
    }
    Ok(kind)
}

/// Finds the image `name` in `dir` and checks it: a file in the folder itself (a link out of the
/// folder is not followed), not empty, at most [`MAX_IMAGE_BYTES`], beginning like its extension
/// says. Returns where it is and what it is.
pub fn locate_image(dir: &Path, name: &str) -> Result<(PathBuf, ImageKind), String> {
    let kind = image_name(name).map_err(str::to_string)?;
    let root = std::fs::canonicalize(dir)
        .map_err(|error| format!("the config folder cannot be read ({error})"))?;
    let real = std::fs::canonicalize(dir.join(name)).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "there is no such file in the config folder".to_string()
        } else {
            format!("the file cannot be read ({error})")
        }
    })?;
    if real.parent() != Some(root.as_path()) {
        return Err("the image must be a file in the config folder itself".into());
    }
    let meta =
        std::fs::metadata(&real).map_err(|error| format!("the file cannot be read ({error})"))?;
    if !meta.is_file() {
        return Err("that is not a file".into());
    }
    if meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES {
        return Err(format!(
            "the image is {} bytes; it must be 1 byte to 8 MiB",
            meta.len()
        ));
    }
    let mut head = [0u8; 12];
    let mut file =
        std::fs::File::open(&real).map_err(|error| format!("the file cannot be read ({error})"))?;
    let read = file
        .read(&mut head)
        .map_err(|error| format!("the file cannot be read ({error})"))?;
    if !kind.matches(&head[..read]) {
        return Err("the file is not the kind of image its extension says".into());
    }
    Ok((real, kind))
}

/// The image for `GET /api/theme/background`: checked again now, then read.
pub fn load_background(dir: &Path, name: &str) -> Result<(Vec<u8>, ImageKind), String> {
    let (path, kind) = locate_image(dir, name)?;
    let file =
        std::fs::File::open(&path).map_err(|error| format!("the file cannot be read ({error})"))?;
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("the file cannot be read ({error})"))?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("the image is larger than 8 MiB".into());
    }
    Ok((bytes, kind))
}

// ------------------------------------------------------------------------------------------
// Validation
// ------------------------------------------------------------------------------------------

struct Checker<'a> {
    /// where each key was written (none for a posted theme)
    lines: Option<HashMap<String, u32>>,
    dir: &'a Path,
    problems: Vec<Problem>,
    dropped: usize,
    image_named: Option<String>,
}

const COLOUR_WORDS: &str = "a colour is #rgb, #rrggbb or #rrggbbaa in quotes";

impl Checker<'_> {
    fn report(&mut self, level: Level, key: &str, value: String, why: String) {
        if self.problems.len() >= MAX_PROBLEMS {
            self.dropped += 1;
            return;
        }
        let line = self
            .lines
            .as_ref()
            .and_then(|lines| lines.get(key))
            .copied();
        self.problems.push(Problem {
            level,
            line,
            key: clip(key, 2 * CLIP_CHARS),
            value: clip(&value, CLIP_CHARS),
            why,
        });
    }

    fn error(&mut self, key: &str, entry: &Entry, why: impl Into<String>) {
        self.report(Level::Error, key, show(&entry.node), why.into());
    }

    fn warning(&mut self, key: &str, entry: &Entry, why: impl Into<String>) {
        self.report(Level::Warning, key, show(&entry.node), why.into());
    }

    fn unknown(&mut self, key: &str, entry: &Entry) {
        self.warning(key, entry, "unknown key: left out");
    }

    fn table<'e>(&mut self, key: &str, entry: &'e Entry) -> Option<&'e [Entry]> {
        match &entry.node {
            Node::Table(items) => Some(items),
            _ => {
                self.error(key, entry, format!("this must be a table: write [{key}]"));
                None
            }
        }
    }

    /// `name` and `author`.
    fn label(&mut self, key: &str, entry: &Entry) -> Option<String> {
        let Node::Str(text) = &entry.node else {
            self.error(key, entry, "this must be text in quotes");
            return None;
        };
        let cleaned = clean(text);
        let cleaned = cleaned.trim();
        if cleaned.is_empty() {
            return None;
        }
        if cleaned.chars().count() > MAX_LABEL_CHARS {
            self.warning(key, entry, "shortened to 60 characters");
            return Some(cleaned.chars().take(MAX_LABEL_CHARS).collect());
        }
        Some(cleaned.to_string())
    }

    fn colour(&mut self, key: &str, entry: &Entry) -> Option<String> {
        let found = match &entry.node {
            Node::Str(text) => colour(text),
            _ => None,
        };
        if found.is_none() {
            self.error(key, entry, COLOUR_WORDS);
        }
        found
    }

    fn number(&mut self, key: &str, entry: &Entry, (low, high): (f64, f64)) -> Option<f64> {
        let value = match &entry.node {
            Node::Int(number) => *number as f64,
            Node::Float(number) if number.is_finite() => *number,
            _ => {
                self.error(key, entry, "this must be a number");
                return None;
            }
        };
        if value < low || value > high {
            self.error(key, entry, format!("this must be between {low} and {high}"));
            return None;
        }
        Some(round2(value))
    }

    fn weight(&mut self, key: &str, entry: &Entry) -> Option<u16> {
        let value = match &entry.node {
            Node::Int(number) => Some(*number),
            Node::Float(number) if number.is_finite() && number.fract() == 0.0 => {
                Some(number.clamp(-1e9, 1e9) as i64)
            }
            _ => None,
        };
        let weight = value
            .and_then(|number| u16::try_from(number).ok())
            .filter(|weight| WEIGHTS.contains(weight));
        if weight.is_none() {
            self.error(key, entry, "this must be 300, 400, 500, 600, 700 or 800");
        }
        weight
    }

    fn flag(&mut self, key: &str, entry: &Entry) -> Option<bool> {
        match &entry.node {
            Node::Bool(flag) => Some(*flag),
            _ => {
                self.error(key, entry, "this must be true or false");
                None
            }
        }
    }

    /// `[colors]` and `[chart]`: any valid name, up to [`MAX_NAMES`].
    fn names(&mut self, section: &str, entry: &Entry) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        let Some(items) = self.table(section, entry) else {
            return out;
        };
        for (index, item) in items.iter().enumerate() {
            let key = format!("{section}.{}", clip(&item.key, MAX_NAME_CHARS));
            if index >= MAX_NAMES {
                self.report(
                    Level::Error,
                    &key,
                    String::new(),
                    format!("a section holds at most {MAX_NAMES} names: this one and the rest are left out"),
                );
                break;
            }
            if !valid_name(&item.key) {
                self.error(
                    &key,
                    item,
                    "not a valid name: a to z, 0 to 9 and hyphens, starting with a letter, at most 40 characters",
                );
                continue;
            }
            if let Some(found) = self.colour(&key, item) {
                out.insert(item.key.clone(), found);
            }
        }
        out
    }

    fn family(&mut self, key: &str, entry: &Entry) -> Option<Vec<String>> {
        const SHAPE: &str = "a font name, or a short list like \"JetBrains Mono, monospace\"";
        let parts: Vec<String> = match &entry.node {
            Node::Str(text) => text
                .split(',')
                .map(|part| part.trim().to_string())
                .collect(),
            Node::List(items) => {
                let mut parts = Vec::new();
                for item in items {
                    match &item.node {
                        Node::Str(text) => parts.push(text.trim().to_string()),
                        _ => {
                            self.error(key, entry, format!("this must be {SHAPE}"));
                            return None;
                        }
                    }
                }
                parts
            }
            _ => {
                self.error(key, entry, format!("this must be {SHAPE}"));
                return None;
            }
        };
        if parts.is_empty() || parts.len() > MAX_FAMILY_NAMES {
            self.error(
                key,
                entry,
                format!("this lists 1 to {MAX_FAMILY_NAMES} fonts"),
            );
            return None;
        }
        let mut names = Vec::new();
        for part in &parts {
            match font_name(part) {
                Ok(name) => names.push(name),
                Err(why) => {
                    self.error(key, entry, why);
                    return None;
                }
            }
        }
        Some(names)
    }

    fn font(&mut self, key: &str, entry: &Entry) -> Option<Font> {
        let items = self.table(key, entry)?;
        let mut font = Font::default();
        for item in items {
            let path = format!("{key}.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "family" => font.family = self.family(&path, item),
                "size_px" => font.size_px = self.number(&path, item, SIZE_PX),
                "weight" => font.weight = self.weight(&path, item),
                _ => self.unknown(&path, item),
            }
        }
        (font != Font::default()).then_some(font)
    }

    fn fonts(&mut self, entry: &Entry) -> Fonts {
        let mut out = Fonts::default();
        let Some(items) = self.table("fonts", entry) else {
            return out;
        };
        for item in items {
            let path = format!("fonts.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "numbers" => out.numbers = self.font(&path, item),
                "labels" => out.labels = self.font(&path, item),
                "headings" => out.headings = self.font(&path, item),
                _ => self.unknown(&path, item),
            }
        }
        out
    }

    fn shape(&mut self, entry: &Entry) -> Shape {
        let mut out = Shape::default();
        let Some(items) = self.table("shape", entry) else {
            return out;
        };
        for item in items {
            let path = format!("shape.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "radius_card_px" => out.radius_card_px = self.number(&path, item, RADIUS_PX),
                "radius_control_px" => out.radius_control_px = self.number(&path, item, RADIUS_PX),
                "gap_px" => out.gap_px = self.number(&path, item, GAP_PX),
                _ => self.unknown(&path, item),
            }
        }
        out
    }

    fn borders(&mut self, entry: &Entry) -> Borders {
        let mut out = Borders::default();
        let Some(items) = self.table("borders", entry) else {
            return out;
        };
        for item in items {
            let path = format!("borders.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "width_px" => out.width_px = self.number(&path, item, BORDER_PX),
                "color" => out.color = self.colour(&path, item),
                "gradient" => out.gradient = self.gradient(&path, item),
                _ => self.unknown(&path, item),
            }
        }
        out
    }

    fn gradient(&mut self, key: &str, entry: &Entry) -> Option<[String; 2]> {
        let found = match &entry.node {
            Node::List(items) if items.len() == 2 => {
                let ends: Vec<Option<String>> = items
                    .iter()
                    .map(|item| match &item.node {
                        Node::Str(text) => colour(text),
                        _ => None,
                    })
                    .collect();
                match (&ends[0], &ends[1]) {
                    (Some(from), Some(to)) => Some([from.clone(), to.clone()]),
                    _ => None,
                }
            }
            _ => None,
        };
        if found.is_none() {
            self.error(
                key,
                entry,
                "this must be two colours: [\"#rrggbb\", \"#rrggbb\"]",
            );
        }
        found
    }

    fn panels(&mut self, entry: &Entry) -> Panels {
        let mut out = Panels::default();
        let Some(items) = self.table("panels", entry) else {
            return out;
        };
        for item in items {
            let path = format!("panels.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "opacity" => out.opacity = self.number(&path, item, OPACITY),
                _ => self.unknown(&path, item),
            }
        }
        out
    }

    fn background(&mut self, entry: &Entry) -> Background {
        let mut out = Background::default();
        let Some(items) = self.table("background", entry) else {
            return out;
        };
        for item in items {
            let path = format!("background.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "image" => out.image = self.image(&path, item),
                "dim" => out.dim = self.number(&path, item, DIM),
                "blur_px" => out.blur_px = self.number(&path, item, BLUR_PX),
                _ => self.unknown(&path, item),
            }
        }
        out
    }

    fn image(&mut self, key: &str, entry: &Entry) -> Option<String> {
        let Node::Str(name) = &entry.node else {
            self.error(key, entry, "this must be a file name in quotes");
            return None;
        };
        // the text is trimmed once, so the name the page is told is the name that was checked
        let name = name.trim();
        if image_name(name).is_ok() {
            self.image_named = Some(name.to_string());
        }
        match locate_image(self.dir, name) {
            Ok(_) => Some(name.to_string()),
            Err(why) => {
                self.error(key, entry, why);
                None
            }
        }
    }

    fn effects(&mut self, entry: &Entry) -> Effects {
        let mut out = Effects::default();
        let Some(items) = self.table("effects", entry) else {
            return out;
        };
        for item in items {
            let path = format!("effects.{}", clip(&item.key, MAX_NAME_CHARS));
            match item.key.as_str() {
                "animations" => out.animations = self.flag(&path, item),
                "price_flash" => out.price_flash = self.flag(&path, item),
                _ => self.unknown(&path, item),
            }
        }
        out
    }
}

fn check(root: &Node, text: Option<&str>, dir: &Path) -> Parsed {
    let mut checker = Checker {
        lines: text.map(index_lines),
        dir,
        problems: Vec::new(),
        dropped: 0,
        image_named: None,
    };
    let mut theme = Theme::default();
    if let Node::Table(entries) = root {
        for entry in entries {
            let key = clip(&entry.key, MAX_NAME_CHARS);
            match entry.key.as_str() {
                "name" => theme.name = checker.label("name", entry),
                "author" => theme.author = checker.label("author", entry),
                "colors" => theme.colors = checker.names("colors", entry),
                "chart" => theme.chart = checker.names("chart", entry),
                "fonts" => theme.fonts = checker.fonts(entry),
                "shape" => theme.shape = checker.shape(entry),
                "borders" => theme.borders = checker.borders(entry),
                "panels" => theme.panels = checker.panels(entry),
                "background" => theme.background = checker.background(entry),
                "effects" => theme.effects = checker.effects(entry),
                _ => checker.warning(&key, entry, "unknown section or key: left out"),
            }
        }
    }
    let mut problems = checker.problems;
    if checker.dropped > 0 {
        problems.push(Problem {
            level: Level::Warning,
            line: None,
            key: String::new(),
            value: String::new(),
            why: format!("{} more problems are not listed", checker.dropped),
        });
    }
    Parsed {
        theme,
        problems,
        image_named: checker.image_named,
    }
}

/// Where each key of the text was written: `section.key` (and every table on the way) -> the
/// 1-based line that first names it. A line reading only, not a parser: a value spread over lines
/// or an odd spelling may leave a key without a line, and a problem then names none.
fn index_lines(text: &str) -> HashMap<String, u32> {
    let mut lines = HashMap::new();
    let mut table: Vec<String> = Vec::new();
    let mut open: Option<&'static str> = None;
    for (index, raw) in text.lines().enumerate() {
        let number = index as u32 + 1;
        if let Some(delimiter) = open {
            if raw.contains(delimiter) {
                open = None;
            }
            continue;
        }
        let line = raw.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut record = |path: &[String]| {
            for end in 1..=path.len() {
                lines.entry(path[..end].join(".")).or_insert(number);
            }
        };
        if let Some(header) = line.strip_prefix('[') {
            let header = header.strip_prefix('[').unwrap_or(header);
            if let Some((keys, _)) = split_key(header, ']') {
                table = keys;
                record(&table);
            }
            continue;
        }
        if let Some((keys, value)) = split_key(line, '=') {
            let mut path = table.clone();
            path.extend(keys);
            record(&path);
            for delimiter in ["\"\"\"", "'''"] {
                if value.matches(delimiter).count() % 2 == 1 {
                    open = Some(delimiter);
                }
            }
        }
    }
    lines
}

/// The dotted key at the start of `text` and what follows its `stop` character.
fn split_key(text: &str, stop: char) -> Option<(Vec<String>, &str)> {
    let mut keys = Vec::new();
    let mut rest = text.trim_start();
    loop {
        let (key, after) = if let Some(quoted) = rest.strip_prefix('"') {
            let mut end = None;
            let mut escaped = false;
            for (at, c) in quoted.char_indices() {
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == '"' {
                    end = Some(at);
                    break;
                }
            }
            let end = end?;
            (
                quoted[..end].replace("\\\"", "\"").replace("\\\\", "\\"),
                &quoted[end + 1..],
            )
        } else if let Some(quoted) = rest.strip_prefix('\'') {
            let end = quoted.find('\'')?;
            (quoted[..end].to_string(), &quoted[end + 1..])
        } else {
            let end = rest.find(|c: char| c == '.' || c == stop || c.is_whitespace())?;
            if end == 0 {
                return None;
            }
            (rest[..end].to_string(), &rest[end..])
        };
        keys.push(key);
        let after = after.trim_start();
        if let Some(next) = after.strip_prefix('.') {
            rest = next.trim_start();
            continue;
        }
        return Some((keys, after.strip_prefix(stop)?));
    }
}

/// Reads the text of a theme file. A file that is not TOML gives the parser's line and message
/// and no theme: the caller keeps the last good one.
pub fn parse_text(text: &str, dir: &Path) -> Result<Parsed, Problem> {
    // editors on Windows put a byte order mark in front
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let root: Node = toml::from_str(text).map_err(|error| {
        let line = error.span().map(|span| {
            1 + text.as_bytes()[..span.start.min(text.len())]
                .iter()
                .filter(|b| **b == b'\n')
                .count() as u32
        });
        Problem::whole_file(
            format!("not valid TOML: {}", clip(error.message(), 160)),
            line,
        )
    })?;
    Ok(check(&root, Some(text), dir))
}

/// Reads a theme the page sends (the same shape as the wire form, `fonts.*.family` as a list or
/// as text), with the same validator.
pub fn parse_json(value: &Value, dir: &Path) -> Result<Parsed, Problem> {
    if !value.is_object() {
        return Err(Problem::whole_file("a theme is a JSON object".into(), None));
    }
    Ok(check(&from_json(value, 0), None, dir))
}

// ------------------------------------------------------------------------------------------
// Writing the file
// ------------------------------------------------------------------------------------------

fn quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn number(value: f64) -> String {
    format!("{value}")
}

/// A theme as the text of the file: readable, commented, in a fixed order, so that a saved file
/// can be edited by hand and compared with another. What [`parse_text`] reads back is the same
/// theme.
pub fn to_toml(theme: &Theme) -> String {
    let mut out = String::new();
    out.push_str("# KERF theme. The desk repaints when this file is saved.\n");
    out.push_str("# Every key is optional: a key that is missing keeps the default look.\n");
    out.push_str("# Colours are \"#rgb\", \"#rrggbb\" or \"#rrggbbaa\".\n");
    if theme.name.is_some() || theme.author.is_some() {
        out.push('\n');
    }
    if let Some(name) = &theme.name {
        out.push_str(&format!("name = {}\n", quoted(name)));
    }
    if let Some(author) = &theme.author {
        out.push_str(&format!("author = {}\n", quoted(author)));
    }
    let names = |out: &mut String, title: &str, hint: &str, map: &BTreeMap<String, String>| {
        if map.is_empty() {
            return;
        }
        out.push_str(&format!("\n# {hint}\n[{title}]\n"));
        for (key, colour) in map {
            out.push_str(&format!("{key} = {}\n", quoted(colour)));
        }
    };
    names(
        &mut out,
        "colors",
        "Interface colours, by token name.",
        &theme.colors,
    );
    names(&mut out, "chart", "Chart colours, by name.", &theme.chart);
    let roles = [
        ("numbers", &theme.fonts.numbers, "Prices and sizes."),
        ("labels", &theme.fonts.labels, "Labels and buttons."),
        ("headings", &theme.fonts.headings, "Headings."),
    ];
    for (role, font, hint) in roles {
        let Some(font) = font else { continue };
        out.push_str(&format!(
            "\n# Font for {}. Fonts installed on this computer only.\n[fonts.{role}]\n",
            hint.trim_end_matches('.').to_lowercase()
        ));
        if let Some(family) = &font.family {
            out.push_str(&format!("family = {}\n", quoted(&family.join(", "))));
        }
        if let Some(size) = font.size_px {
            out.push_str(&format!("size_px = {}\n", number(size)));
        }
        if let Some(weight) = font.weight {
            out.push_str(&format!("weight = {weight}\n"));
        }
    }
    let shape = &theme.shape;
    if *shape != Shape::default() {
        out.push_str("\n# Corner radii and the gap between panels, in pixels.\n[shape]\n");
        for (key, value) in [
            ("radius_card_px", shape.radius_card_px),
            ("radius_control_px", shape.radius_control_px),
            ("gap_px", shape.gap_px),
        ] {
            if let Some(value) = value {
                out.push_str(&format!("{key} = {}\n", number(value)));
            }
        }
    }
    let borders = &theme.borders;
    if *borders != Borders::default() {
        out.push_str(
            "\n# Panel borders: width in pixels, a colour, or a two-colour gradient.\n[borders]\n",
        );
        if let Some(width) = borders.width_px {
            out.push_str(&format!("width_px = {}\n", number(width)));
        }
        if let Some(color) = &borders.color {
            out.push_str(&format!("color = {}\n", quoted(color)));
        }
        if let Some([from, to]) = &borders.gradient {
            out.push_str(&format!("gradient = [{}, {}]\n", quoted(from), quoted(to)));
        }
    }
    if let Some(opacity) = theme.panels.opacity {
        out.push_str(&format!(
            "\n# How opaque panels are, 0.5 to 1.\n[panels]\nopacity = {}\n",
            number(opacity)
        ));
    }
    let background = &theme.background;
    if *background != Background::default() {
        out.push_str(
            "\n# A picture behind the panels: a png, jpg or webp file in this folder.\n[background]\n",
        );
        if let Some(image) = &background.image {
            out.push_str(&format!("image = {}\n", quoted(image)));
        }
        if let Some(dim) = background.dim {
            out.push_str(&format!("dim = {}\n", number(dim)));
        }
        if let Some(blur) = background.blur_px {
            out.push_str(&format!("blur_px = {}\n", number(blur)));
        }
    }
    let effects = &theme.effects;
    if *effects != Effects::default() {
        out.push_str("\n# Motion.\n[effects]\n");
        if let Some(on) = effects.animations {
            out.push_str(&format!("animations = {on}\n"));
        }
        if let Some(on) = effects.price_flash {
            out.push_str(&format!("price_flash = {on}\n"));
        }
    }
    out
}

/// One writer at a time: a save and a reset must not interleave.
static WRITING: Mutex<()> = Mutex::new(());

/// What a save did.
#[derive(Debug, PartialEq)]
pub struct Saved {
    /// the file that was there is kept as `kerf-theme.toml.bak`
    pub backed_up: bool,
    /// what the validator said that does not stop the save (unknown keys)
    pub warnings: Vec<Problem>,
}

#[derive(Debug, PartialEq)]
pub enum SaveError {
    /// the theme has a value that fails: nothing was written
    Invalid(Vec<Problem>),
    Io(String),
}

pub fn path_in(dir: &Path) -> PathBuf {
    dir.join(THEME_FILE)
}

pub fn backup_in(dir: &Path) -> PathBuf {
    dir.join(BACKUP_FILE)
}

/// A theme the page (or an agent's proposal) sends, read and checked as a file is: the one
/// validation every way of writing a theme goes through. `Err` holds the problems when there is a
/// value that fails (nothing may be written then); the `Ok` parse still carries the warnings
/// (an unknown key, a name that was shortened), which do not stop a save.
pub fn validate(dir: &Path, theme: &Value) -> Result<Parsed, Vec<Problem>> {
    let parsed = parse_json(theme, dir).map_err(|problem| vec![problem])?;
    if parsed
        .problems
        .iter()
        .any(|problem| problem.level == Level::Error)
    {
        return Err(parsed.problems);
    }
    Ok(parsed)
}

/// The words a refusal of a theme starts with: the first value that failed, `key: why`.
pub fn problem_words(problems: &[Problem]) -> String {
    let first = problems
        .iter()
        .find(|problem| problem.level == Level::Error)
        .or(problems.first());
    first.map_or("the theme is not valid".to_string(), |problem| {
        if problem.key.is_empty() {
            problem.why.clone()
        } else {
            format!("{}: {}", problem.key, problem.why)
        }
    })
}

/// Writes a theme the page sent: validated like a file, then written atomically in the readable
/// layout. The file that was there is copied to `kerf-theme.toml.bak` first (not when the new
/// text is the same, so a second click does not push the person's own file out of the backup).
pub fn save(dir: &Path, theme: &Value) -> Result<Saved, SaveError> {
    let parsed = validate(dir, theme).map_err(SaveError::Invalid)?;
    write_parsed(dir, parsed)
}

/// Writes a theme file the person imported (the text of a `kerf-theme.toml`): read and validated
/// as the file is, then written in the readable layout like [`save`].
pub fn save_text(dir: &Path, text: &str) -> Result<Saved, SaveError> {
    let parsed = parse_text(text, dir).map_err(|problem| SaveError::Invalid(vec![problem]))?;
    if parsed
        .problems
        .iter()
        .any(|problem| problem.level == Level::Error)
    {
        return Err(SaveError::Invalid(parsed.problems));
    }
    write_parsed(dir, parsed)
}

fn write_parsed(dir: &Path, parsed: Parsed) -> Result<Saved, SaveError> {
    let text = to_toml(&parsed.theme);
    let path = path_in(dir);
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let io = |what: &str, error: std::io::Error| {
        SaveError::Io(format!("{what} {} ({error})", path.display()))
    };
    let backed_up = match std::fs::read(&path) {
        Ok(old) if old == text.as_bytes() => {
            return Ok(Saved {
                backed_up: false,
                warnings: parsed.problems,
            })
        }
        Ok(_) => {
            std::fs::copy(&path, backup_in(dir))
                .map_err(|error| io("the old file could not be kept as a backup next to", error))?;
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(io("could not read", error)),
    };
    crate::config::write_atomically(&path, text.as_bytes(), false)
        .map_err(|error| io("could not write", error))?;
    Ok(Saved {
        backed_up,
        warnings: parsed.problems,
    })
}

/// Back to the default look: the file becomes `kerf-theme.toml.bak` (an older backup is
/// replaced). `false`: there was no file.
pub fn reset(dir: &Path) -> Result<bool, String> {
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    match std::fs::rename(path_in(dir), backup_in(dir)) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!(
            "{} could not be set aside ({error})",
            path_in(dir).display()
        )),
    }
}

/// The text of the theme file as it is now; none when there is no file (or it cannot be read).
pub fn read_text(dir: &Path) -> Option<String> {
    std::fs::read_to_string(path_in(dir)).ok()
}

/// Takes back the theme a proposal wrote, one step: `written` is the text of the file as the
/// proposal left it. The file is looked at first and only a file that still says exactly that is
/// touched (a theme the person changed since is theirs, and is never swapped for an older one).
/// When the proposal replaced a file (`had_file`) the file and its `.bak` change places, so the
/// theme that was there comes back and the proposed one is kept as the backup; when there was no
/// file the proposed one is set aside as the backup, as a reset does.
pub fn undo(dir: &Path, written: &str, had_file: bool) -> Result<(), String> {
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let path = path_in(dir);
    let backup = backup_in(dir);
    match std::fs::read_to_string(&path) {
        Ok(now) if now == written => {}
        Ok(_) => {
            return Err("the theme file was changed after this proposal was applied: nothing was undone (Setup > Appearance changes the theme)".into())
        }
        Err(_) => return Err("the theme file is not there any more: nothing to undo".into()),
    }
    let failed = |what: &str, error: std::io::Error| format!("{what} ({error})");
    if !had_file {
        return std::fs::rename(&path, &backup)
            .map_err(|error| failed("the theme could not be set aside", error));
    }
    if !backup.exists() {
        return Err("the backup of the theme that was there is gone: nothing to go back to".into());
    }
    let swap = dir.join(format!("{THEME_FILE}.undo"));
    let _ = std::fs::remove_file(&swap);
    std::fs::rename(&path, &swap)
        .map_err(|error| failed("the theme could not be set aside", error))?;
    if let Err(error) = std::fs::rename(&backup, &path) {
        // put the proposed theme back where it was: the person is left as they were
        let _ = std::fs::rename(&swap, &path);
        return Err(failed("the earlier theme could not be put back", error));
    }
    std::fs::rename(&swap, &backup)
        .map_err(|error| failed("the proposed theme could not be kept as the backup", error))
}

// ------------------------------------------------------------------------------------------
// The watcher
// ------------------------------------------------------------------------------------------

/// Where what the page shows comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// there is a `kerf-theme.toml` (the theme shown is the last good one when it is broken)
    File,
    /// there is none
    Default,
}

/// What is shown now.
#[derive(Debug, Clone, PartialEq)]
struct Shown {
    theme: Theme,
    problems: Vec<Problem>,
    source: Source,
}

impl Shown {
    fn default_look() -> Shown {
        Shown {
            theme: Theme::default(),
            problems: Vec::new(),
            source: Source::Default,
        }
    }
}

/// What a look at the files stood on: modification time (ns) and length, of the theme file and of
/// the image it names. Equal means nothing was changed since.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fingerprint {
    file: Option<(u64, u64)>,
    /// `Some(None)`: the file names an image that is not there
    image: Option<Option<(u64, u64)>>,
}

fn stat(path: &Path) -> Result<Option<(u64, u64)>, std::io::Error> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            let ns = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_nanos() as u64);
            Ok(Some((ns, meta.len())))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// A look at the files, to run anywhere (a blocking thread): it holds what it needs and nothing
/// of the core.
#[derive(Debug, Clone)]
pub struct Job {
    dir: PathBuf,
    seen: Option<Fingerprint>,
    image: Option<String>,
    generation: u64,
}

#[derive(Debug)]
pub enum Outcome {
    /// nothing changed since the last look
    Same,
    /// there is no file
    Gone,
    /// the file is empty: a save in two steps may be half done
    Blank,
    /// the file did not read or is not TOML
    Bad(Problem),
    Good(Box<Parsed>),
}

/// What a [`Job`] found.
#[derive(Debug)]
pub struct Probe {
    generation: u64,
    print: Fingerprint,
    outcome: Outcome,
}

/// The text of the theme file, `None` when there is none.
fn read_file(path: &Path) -> Result<Option<String>, String> {
    // a folder cannot be opened as a file on every system: say what it is first
    match std::fs::metadata(path) {
        Ok(meta) if !meta.is_file() => return Err("is not a file".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => {}
    }
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("cannot be read ({error})")),
    };
    let meta = file
        .metadata()
        .map_err(|error| format!("cannot be read ({error})"))?;
    if !meta.is_file() {
        return Err("is not a file".into());
    }
    let too_big = || {
        format!(
            "is larger than {} KiB: a theme file is not read when it is",
            MAX_FILE_BYTES / 1024
        )
    };
    if meta.len() > MAX_FILE_BYTES {
        return Err(too_big());
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("cannot be read ({error})"))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(too_big());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "is not valid UTF-8 text".into())
}

impl Job {
    /// Looks at the files. `force`: reads the file even when it looks the same.
    pub fn run(self, force: bool) -> Probe {
        let path = path_in(&self.dir);
        let print_of = |image: &Option<String>| -> Result<Fingerprint, std::io::Error> {
            Ok(Fingerprint {
                file: stat(&path)?,
                image: match image {
                    Some(name) => Some(stat(&self.dir.join(name))?),
                    None => None,
                },
            })
        };
        let print = match print_of(&self.image) {
            Ok(print) => print,
            Err(error) => {
                return Probe {
                    generation: self.generation,
                    print: Fingerprint {
                        file: None,
                        image: None,
                    },
                    outcome: Outcome::Bad(Problem::whole_file(
                        format!("{THEME_FILE} cannot be read ({error})"),
                        None,
                    )),
                }
            }
        };
        if !force && self.seen.as_ref() == Some(&print) {
            return Probe {
                generation: self.generation,
                print,
                outcome: Outcome::Same,
            };
        }
        let outcome = match read_file(&path) {
            Ok(None) => Outcome::Gone,
            Ok(Some(text)) if text.trim().is_empty() => Outcome::Blank,
            Ok(Some(text)) => match parse_text(&text, &self.dir) {
                Ok(parsed) => Outcome::Good(Box::new(parsed)),
                Err(problem) => Outcome::Bad(problem),
            },
            Err(why) => Outcome::Bad(Problem::whole_file(format!("{THEME_FILE} {why}"), None)),
        };
        // the image the text names now, not the one the last look knew of
        let print = match &outcome {
            Outcome::Good(parsed) => print_of(&parsed.image_named).unwrap_or(print),
            _ => print,
        };
        Probe {
            generation: self.generation,
            print,
            outcome,
        }
    }
}

/// Keeps what the desk shows of the theme file and decides when to look at it again. It does no
/// disk work itself: [`Watcher::begin`] hands out a [`Job`], [`Watcher::apply`] takes its
/// [`Probe`] back and says what to push (the `{"t":"theme"}` message), or nothing.
pub struct Watcher {
    dir: PathBuf,
    shown: Shown,
    /// the page was told what is shown since this watcher began or was woken
    announced: bool,
    /// what the look behind `shown` stood on (none: the next look reads the file)
    seen: Option<Fingerprint>,
    image: Option<String>,
    next_ms: u64,
    busy_since: Option<u64>,
    /// a look taken before the last forced one is out of date and is dropped
    generation: u64,
    /// the file was empty or bad at the last look and is being looked at once more
    retrying: bool,
    /// changes with every message that differs from the one before (the page's cache key)
    rev: u64,
}

impl Watcher {
    pub fn new(dir: PathBuf) -> Watcher {
        Watcher {
            dir,
            shown: Shown::default_look(),
            announced: false,
            seen: None,
            image: None,
            next_ms: 0,
            busy_since: None,
            generation: 0,
            retrying: false,
            rev: 0,
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The desk came to the front (or was just made): the next look reads the file and tells
    /// the page, whatever it found.
    pub fn wake(&mut self) {
        self.announced = false;
        self.seen = None;
        self.next_ms = 0;
        self.busy_since = None;
        self.retrying = false;
        self.generation += 1;
    }

    /// A look to take now, or none when it is not time (or one is out).
    pub fn begin(&mut self, now: u64) -> Option<Job> {
        if self
            .busy_since
            .is_some_and(|since| now.saturating_sub(since) < STUCK_MS)
            || now < self.next_ms
        {
            return None;
        }
        self.busy_since = Some(now);
        self.next_ms = now + CHECK_EVERY_MS;
        Some(self.job())
    }

    fn job(&self) -> Job {
        Job {
            dir: self.dir.clone(),
            seen: self.seen.clone(),
            image: self.image.clone(),
            generation: self.generation,
        }
    }

    /// A look now, in the caller's thread, whatever the clock says: after the desk wrote the
    /// file itself. Looks taken earlier and still out are dropped when they return.
    pub fn look_now(&mut self, now: u64) -> Option<Value> {
        self.generation += 1;
        self.busy_since = None;
        self.retrying = false;
        let probe = self.job().run(true);
        self.next_ms = now + CHECK_EVERY_MS;
        self.apply(probe, now)
    }

    /// `begin`, the look and `apply` in one, in the caller's thread (tests, a core without a
    /// runtime).
    pub fn poll(&mut self, now: u64) -> Option<Value> {
        let job = self.begin(now)?;
        self.apply(job.run(false), now)
    }

    /// What a look found. Returns the message to push when what is shown changed.
    pub fn apply(&mut self, probe: Probe, now: u64) -> Option<Value> {
        if probe.generation != self.generation {
            return None;
        }
        self.busy_since = None;
        let retry_first = |watcher: &mut Watcher| {
            watcher.retrying = true;
            watcher.seen = None;
            watcher.next_ms = now + RETRY_MS;
        };
        let was_retrying = std::mem::replace(&mut self.retrying, false);
        let shown = match probe.outcome {
            Outcome::Same => {
                // a retry is only ever asked for with `seen` cleared, so this cannot be one
                self.retrying = was_retrying;
                return None;
            }
            Outcome::Gone => {
                self.seen = Some(probe.print);
                self.image = None;
                Shown::default_look()
            }
            Outcome::Blank if !was_retrying => {
                retry_first(self);
                return None;
            }
            // still empty after the second look: it is an empty theme, the default look
            Outcome::Blank => {
                self.seen = Some(probe.print);
                self.image = None;
                Shown {
                    theme: Theme::default(),
                    problems: Vec::new(),
                    source: Source::File,
                }
            }
            Outcome::Bad(_) if !was_retrying => {
                retry_first(self);
                return None;
            }
            // the last good theme stays; the person is told what is wrong
            Outcome::Bad(problem) => {
                self.seen = Some(probe.print);
                Shown {
                    theme: self.shown.theme.clone(),
                    problems: vec![problem],
                    source: Source::File,
                }
            }
            Outcome::Good(parsed) => {
                self.seen = Some(probe.print);
                self.image = parsed.image_named.clone();
                Shown {
                    theme: parsed.theme,
                    problems: parsed.problems,
                    source: Source::File,
                }
            }
        };
        let changed = !self.announced || shown != self.shown;
        self.shown = shown;
        if !changed {
            return None;
        }
        self.announced = true;
        self.rev = now.max(self.rev + 1);
        Some(self.message())
    }

    /// `GET /api/theme`'s data and the `theme` message without its `t`.
    pub fn view(&self) -> Value {
        json!({
            "theme": self.shown.theme,
            "problems": self.shown.problems,
            "file": path_in(&self.dir).display().to_string(),
            "source": self.shown.source,
            "rev": self.rev,
        })
    }

    /// The message every page gets on a change and with its first hello.
    pub fn message(&self) -> Value {
        let mut message = self.view();
        message["t"] = json!("theme");
        message
    }
}

#[cfg(test)]
#[path = "theme_tests.rs"]
mod tests;

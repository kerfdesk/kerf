// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The tokens of the bots that connect to the desk (T-034, stage 1).
//!
//! One token per bot. The token is shown once, when it is made; `kerf-bots.json` next to the
//! config keeps only its SHA-256 (the file is the owner's alone, as the other secrets are). A bot
//! is let in through `/hl/<token>/...` (`hl_compat.rs`), the path of Hyperliquid's own API, so
//! that a program written for the official SDK changes one line. What a bot may do is the
//! grant: PAPER or LIVE, the markets, the most one order may be worth in USD.

use crate::bot_wall::Limits;
use crate::config::write_atomically;
use hl_core::hip3::Universe;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

const FILE: &str = "kerf-bots.json";
/// 2: a 0 in the limits is "no limit" (in the pre-release builds that wrote 1 some zeros refused).
const SCHEMA: u32 = 2;
/// How many bots one desk holds.
pub const MAX_BOTS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BotMode {
    Paper,
    Live,
    /// PAPER on a recording of one market (`replay_tape.rs`), in a sandbox of its own
    Replay,
}

/// The longest name of a bot.
pub const NAME_LONGEST: usize = 40;

/// The one rule of a bot's name, for a new bot and for a renamed one: the spaces at its ends are cut, it is one line
/// of at most [`NAME_LONGEST`] characters, and it is not empty. A character that breaks the line or turns the text
/// round is refused, not dropped: the name goes into the log, the journal and the page as it is written.
pub fn clean_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("a bot needs a name".into());
    }
    if name.chars().any(breaks_the_line) {
        return Err("a bot's name is one line of letters, digits and signs: this one has a character that breaks the line or turns the text round".into());
    }
    let cut: String = name.chars().take(NAME_LONGEST).collect();
    // a name nobody can see is no name: the list, the journal and the log would show an empty place for it
    if cut.chars().all(shows_nothing) {
        return Err("a bot needs a name".into());
    }
    Ok(cut.trim_end().to_string())
}

/// A character that draws nothing: a space of any kind, a zero-width space or joiner, a soft hyphen, a filler, a blank
/// Braille cell, an invisible operator, a variation selector, a tag.
fn shows_nothing(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{115F}'
                | '\u{1160}'
                | '\u{17B4}'
                | '\u{17B5}'
                | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200D}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2800}'
                | '\u{3164}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{E0000}'..='\u{E007F}'
                | '\u{E0100}'..='\u{E01EF}'
        )
}

/// A control character (a new line, a tab, an escape), a line or a paragraph separator (U+2028, U+2029), or a mark
/// that sets the direction of the text (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069).
fn breaks_the_line(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{2028}'
                | '\u{2029}'
                | '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
        )
}

/// What one bot may do. `token_sha256` is the only trace of the token.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BotGrant {
    pub id: u32,
    pub name: String,
    pub mode: BotMode,
    /// the markets the bot may trade; empty = every market the desk allows
    #[serde(default)]
    pub coins: Vec<String>,
    /// the most one order may be worth, USD; 0 = no limit (the extension cap does not apply to bots)
    #[serde(default)]
    pub max_order_usd: f64,
    /// the highest leverage the bot may set; 0 = the market's own limit
    #[serde(default)]
    pub max_leverage: u32,
    /// the position, the price, the rate, the hours, the silence (`bot_wall.rs`)
    #[serde(default)]
    pub limits: Limits,
    /// another builder's code is taken off the bot's orders (and the bot is told); false = it goes with them
    #[serde(default)]
    pub strip_builder: bool,
    pub created_ms: u64,
    /// The world changes with the person's word only (`POST /api/bots/:id/world`), and each change
    /// counts here: a request admitted before it is refused after it.
    #[serde(default)]
    pub world_epoch: u64,
    /// REPLAY: the recording it plays, a name in the recordings folder
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tape: Option<String>,
    /// Chaos (`chaos.rs`): the sandbox brings in its faults (PAPER and REPLAY only)
    #[serde(default)]
    pub chaos: bool,
    /// item 5 of the checklist: a person has read that a position without an exchange stop is not
    /// protected when the desk's machine stops
    #[serde(default)]
    pub ack_host_risk: bool,
    /// moved to LIVE through its checklist: its first fills there are held to small orders
    #[serde(default)]
    pub run_in: bool,
    /// PAPER: how far the exchange is, as the desk makes it seem (one way, each request and answer)
    #[serde(default)]
    pub latency: Latency,
    pub token_sha256: String,
    /// the checklist counts what the sandboxes saw from this time on (a person's Start over); 0: from the start
    #[serde(default)]
    pub checklist_from_ms: u64,
    /// what holds the bot until a person lets it go on, and its loss of the day ([`Kept`])
    #[serde(default, skip_serializing_if = "Kept::is_nothing")]
    pub kept: Kept,
}

/// What holds a bot until a person lets it go on, and what it had lost today. It is in the file with the bot, written
/// there before the desk says "stopped": a restart of the desk neither lets a stopped bot go on nor starts its loss
/// of the day from zero. A bot's world is told with every request (the grant goes with it, to a sandbox too).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Kept {
    /// a person stopped it in the desk (Stop on its card, Stop all): Resume lifts it
    #[serde(default)]
    pub by_person: bool,
    /// its loss of the day reached its limit: Resume lifts it
    #[serde(default)]
    pub day_loss: bool,
    /// the day `lost_usd` is of (days since 1970, UTC)
    #[serde(default)]
    pub day: u64,
    /// what it had lost on that day when the desk last looked (once a second)
    #[serde(default)]
    pub lost_usd: f64,
    /// PAUSE BOTS is on in the desk. Not in the file (the hold has its own): the door says it to the bot's world
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pause_all: bool,
    /// How often a person let it go on since the desk started. What was asked of its day before a Resume is not
    /// written after it ([`BotBook::keep_day`])
    #[serde(skip)]
    pub resumes: u64,
}

impl Kept {
    pub fn is_nothing(&self) -> bool {
        let written = Kept {
            resumes: 0,
            ..self.clone()
        };
        written == Kept::default()
    }
}

/// How far a PAPER bot's exchange seems: a laptop at home (380 ms one way, as measured live), a
/// server near the exchange (75 ms), or no delay at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Latency {
    #[default]
    Laptop,
    Server,
    None,
}

impl Latency {
    pub fn one_way_ms(self) -> u64 {
        match self {
            Latency::Laptop => 380,
            Latency::Server => 75,
            Latency::None => 0,
        }
    }
}

/// Why `coins` cannot be a bot's in `mode` (`skip`: the bot itself), or None: a market is one bot's,
/// as two on one market would close each other's positions. Two lists do not name the same market.
/// A bot with no list has every market that is not named for another bot, so a second bot is made
/// with one press; of two bots with no list a market is the one's that trades there, and the core
/// holds them to that with every order (`Core::bot_market_refusal`).
fn market_taken(
    grants: &[BotGrant],
    skip: Option<u32>,
    mode: BotMode,
    coins: &[String],
) -> Option<String> {
    let names = |g: &BotGrant, coin: &String| !g.coins.is_empty() && g.coin_allowed(coin);
    let (other, coin) = grants
        .iter()
        .filter(|g| Some(g.id) != skip && g.mode == mode)
        .find_map(|g| Some((g, coins.iter().find(|coin| names(g, coin))?)))?;
    Some(format!(
        "{coin} already belongs to {}, and a market is one bot's: name other markets for this one, or remove {}",
        other.name, other.name
    ))
}

/// [`market_taken`] for a bot that is made already: in the world it goes to, with the markets it has or with the one of
/// its new recording. Where neither changes it is not asked again.
fn taken_there(
    grants: &[BotGrant],
    id: u32,
    mode: Option<BotMode>,
    market: Option<&str>,
) -> Option<String> {
    let grant = grants.iter().find(|g| g.id == id)?;
    let to = mode.unwrap_or(grant.mode);
    let coins = market.map_or_else(|| grant.coins.clone(), |m| vec![m.to_string()]);
    let same = to == grant.mode && coins == grant.coins;
    (!same)
        .then(|| market_taken(grants, Some(id), to, &coins))
        .flatten()
}

/// Names the exchange lists in two spellings that differ by the case of letters alone, lower-cased. A bot's markets
/// are kept in the exchange's spelling ([`exact_coins`]) and were then compared with the case of letters ignored, so
/// that a list written before the markets were read (`btc`) names its market too. Were the exchange to list `kPEPE`
/// and `KPEPE`, a bot let onto one would have been let onto the other, and the other's orders and position counted
/// as on the bot's market. None is listed (mainnet, 23.12.2026: 590 perpetuals of 10 dexes, 362 spot pairs, whose
/// wire names are numbers). From the moment one is, those names are compared as they are written.
static CASE_TWINS: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());
static ANY_CASE_TWIN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Reads a market list for names that differ by the case of letters alone. What was seen stays for the process.
pub fn note_markets(universe: &Universe) {
    let mut spelled: std::collections::HashMap<String, &str> = std::collections::HashMap::new();
    let mut twins = Vec::new();
    for market in &universe.markets {
        let lower = market.coin.to_ascii_lowercase();
        match spelled.get(&lower) {
            Some(other) if *other != market.coin.as_str() => twins.push(lower),
            Some(_) => {}
            None => {
                spelled.insert(lower, market.coin.as_str());
            }
        }
    }
    if twins.is_empty() {
        return;
    }
    let mut known = CASE_TWINS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for twin in twins {
        if known.insert(twin.clone()) {
            tracing::error!("the exchange lists two markets that differ by the case of letters alone ({twin}): bots' market lists name them exactly from now on");
        }
    }
    ANY_CASE_TWIN.store(true, Ordering::Relaxed);
}

/// Is `coin` the market a bot's list names by `written`? The same name, or the same with the case of letters
/// ignored unless the exchange tells two markets apart by it ([`note_markets`]).
pub fn same_market(written: &str, coin: &str) -> bool {
    if written == coin {
        return true;
    }
    written.eq_ignore_ascii_case(coin)
        && !(ANY_CASE_TWIN.load(Ordering::Relaxed)
            && CASE_TWINS
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains(&coin.to_ascii_lowercase()))
}

impl BotGrant {
    pub fn coin_allowed(&self, coin: &str) -> bool {
        self.coins.is_empty() || self.coins.iter().any(|c| crate::bots::same_market(c, coin))
    }
}

/// A market as the exchange spells it, from a name a person or a bot wrote: `btc` -> `BTC`,
/// `XYZ:XYZ100` -> `xyz:XYZ100`, the spot pair `hype/usdc` -> `@107`. None: no listed market.
pub fn exact_coin(name: &str, universe: &Universe) -> Option<String> {
    if let Some(market) = universe.get(name) {
        return Some(market.coin.clone());
    }
    let markets = &universe.markets;
    markets
        .iter()
        .find(|m| m.coin.eq_ignore_ascii_case(name))
        .or_else(|| {
            markets
                .iter()
                .find(|m| m.is_spot() && m.name.eq_ignore_ascii_case(name))
        })
        .map(|m| m.coin.clone())
}

/// A bot's markets in the exchange's own spelling, each once, so that case matters nowhere after.
/// Before the market list is read (a first start, no connection) the names stay as written, and
/// so does a HIP-3 name of a dex whose list has not come yet. Err: the names that are no market.
pub fn exact_coins(names: Vec<String>, universe: &Universe) -> Result<Vec<String>, String> {
    note_markets(universe);
    let read = !universe.markets.is_empty();
    let loaded = universe.loaded_dexs();
    let (mut coins, mut unknown, mut delisted) = (Vec::<String>::new(), Vec::new(), Vec::new());
    for name in names.into_iter().map(|c| c.trim().to_string()) {
        if name.is_empty() {
            continue;
        }
        let coin = match read.then(|| exact_coin(&name, universe)) {
            None => name.clone(),
            Some(Some(coin)) if universe.get(&coin).is_some_and(|m| m.is_delisted) => {
                delisted.push(format!("“{name}”"));
                continue;
            }
            Some(Some(coin)) => coin,
            Some(None) => {
                let unread = name
                    .split_once(':')
                    .is_some_and(|(dex, _)| !loaded.iter().any(|d| d.eq_ignore_ascii_case(dex)));
                if !unread {
                    unknown.push(format!("“{name}”"));
                    continue;
                }
                name.clone()
            }
        };
        if !coins.contains(&coin) {
            coins.push(coin);
        }
    }
    let list = |names: &[String]| match names {
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
        [] => String::new(),
    };
    let mut why = Vec::new();
    match unknown.len() {
        0 => {}
        1 => why.push(format!("{} is not a Hyperliquid market", unknown[0])),
        _ => why.push(format!("{} are not Hyperliquid markets", list(&unknown))),
    }
    match delisted.len() {
        0 => {}
        1 => why.push(format!("{} is delisted on Hyperliquid", delisted[0])),
        _ => why.push(format!("{} are delisted on Hyperliquid", list(&delisted))),
    }
    if why.is_empty() {
        Ok(coins)
    } else {
        Err(why.join("; "))
    }
}

#[derive(Serialize, Deserialize)]
struct FileData {
    schema_version: u32,
    bots: Vec<BotGrant>,
    /// the number of the next bot: none is given twice, the orders of a removed bot stay its own
    #[serde(default)]
    next_id: u32,
}

/// The tokens of a desk, as the core sees them too.
pub type Roster = Arc<Mutex<Vec<BotGrant>>>;

/// The tokens of this process's desk (each test has its own).
pub fn roster() -> Roster {
    static ROSTER: std::sync::OnceLock<Roster> = std::sync::OnceLock::new();
    if cfg!(test) {
        return Roster::default();
    }
    ROSTER.get_or_init(Default::default).clone()
}

pub struct BotBook {
    path: PathBuf,
    grants: Roster,
    next_id: AtomicU32,
    /// what writes the bots' days to the file runs already
    keeper: std::sync::atomic::AtomicBool,
    /// the bots' door: who is being moved to another world, and whose requests are inside
    door: Arc<Mutex<Door>>,
}

/// A move of a bot to another world looks whether the bot left anything in the world it leaves, and then moves it:
/// two steps, and a request of the bot that came between them placed an order in the old world after the look. So
/// the bot is held at the door for the move: no new request of its gets in ([`BotBook::pass`]), and the move waits
/// for the ones that are inside ([`BotBook::passing`]) before it looks.
#[derive(Default)]
struct Door {
    moving: std::collections::HashSet<u32>,
    passing: std::collections::HashMap<u32, usize>,
}

/// A request of a bot inside the door, from its admission to its answer.
pub struct Passing {
    door: Arc<Mutex<Door>>,
    id: u32,
}

impl Drop for Passing {
    fn drop(&mut self) {
        if let Ok(mut door) = self.door.lock() {
            let left = door.passing.get(&self.id).copied().unwrap_or(1) - 1;
            if left == 0 {
                door.passing.remove(&self.id);
            } else {
                door.passing.insert(self.id, left);
            }
        }
    }
}

/// A bot held at the door while it is moved.
pub struct Moving {
    door: Arc<Mutex<Door>>,
    id: u32,
}

impl Drop for Moving {
    fn drop(&mut self) {
        if let Ok(mut door) = self.door.lock() {
            door.moving.remove(&self.id);
        }
    }
}

pub fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// `/hl/<token>/info` as the logs may show it: the token never leaves the desk.
pub fn mask_path(path: &str) -> String {
    match path.strip_prefix("/hl/") {
        Some(rest) => {
            let (token, tail) = rest.split_once('/').unwrap_or((rest, ""));
            let shown: String = token.chars().take(4).collect();
            let hidden = token.chars().count().saturating_sub(4);
            if tail.is_empty() {
                format!("/hl/{shown}{}", "*".repeat(hidden.min(8)))
            } else {
                format!("/hl/{shown}{}/{tail}", "*".repeat(hidden.min(8)))
            }
        }
        None => path.to_string(),
    }
}

/// The text as a journal, a log or an answer may show it: the token of an address of the gateway in it is masked, and
/// so is any word that is made like one (64 hex digits with no `0x` before them).
pub fn mask_tokens(text: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric();
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(word) {
        let end = rest[at..].find(|c| !word(c)).map_or(rest.len(), |n| at + n);
        out.push_str(&rest[..at]);
        let found = &rest[at..end];
        let made_like_one = found.len() == 64 && found.bytes().all(|b| b.is_ascii_hexdigit());
        if out.ends_with("/hl/") || made_like_one {
            let masked = mask_path(&format!("/hl/{found}"));
            out.push_str(&masked["/hl/".len()..]);
        } else {
            out.push_str(found);
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

impl BotBook {
    pub fn open(dir: &Path) -> Self {
        let path = dir.join(FILE);
        let read = std::fs::read_to_string(&path);
        let parsed = read
            .as_ref()
            .ok()
            .and_then(|text| serde_json::from_str::<FileData>(text).ok());
        // A file that is there and cannot be read: no token of it is known, so every bot is refused at the door, the
        // stopped ones and the others (stopped, not free). It is put aside under another name: the next bot made
        // would write a new file over it, and with it over the stops and the limits it holds.
        let there = !matches!(&read, Err(e) if e.kind() == std::io::ErrorKind::NotFound);
        if there && parsed.is_none() {
            let aside = dir.join(format!("{FILE}.unreadable-{}", hl_core::now_ms()));
            let moved = std::fs::rename(&path, &aside);
            tracing::error!(
                "the bots' file {} could not be read: no bot is let in. It was put aside as {} ({moved:?}): mend it and put it back, or make the bots again",
                path.display(),
                aside.display()
            );
        }
        let (grants, next) = parsed
            .map(|mut data| {
                if data.schema_version < SCHEMA {
                    data.bots.iter_mut().for_each(|g| g.limits.unchecked = true);
                }
                (data.bots, data.next_id)
            })
            .unwrap_or_default();
        let after = grants.iter().map(|g| g.id).max().unwrap_or(0) + 1;
        let roster = roster();
        if let Ok(mut known) = roster.lock() {
            *known = grants;
        }
        BotBook {
            path,
            grants: roster,
            next_id: AtomicU32::new(next.max(after)),
            keeper: Default::default(),
            door: Default::default(),
        }
    }

    fn save(&self, grants: &[BotGrant]) -> Result<(), String> {
        let data = FileData {
            schema_version: SCHEMA,
            bots: grants.to_vec(),
            next_id: self.next_id.load(Ordering::SeqCst),
        };
        let text = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
        write_atomically(&self.path, text.as_bytes(), true)
            .map_err(|e| format!("could not write {}: {e}", self.path.display()))
    }

    /// Makes a bot. Returns the grant and the token, which is not kept anywhere.
    pub fn create(
        &self,
        name: &str,
        mode: BotMode,
        coins: Vec<String>,
        max_order_usd: f64,
        now_ms: u64,
    ) -> Result<(BotGrant, String), String> {
        self.create_with(name, mode, coins, max_order_usd, Limits::default(), now_ms)
    }

    pub fn create_with(
        &self,
        name: &str,
        mode: BotMode,
        coins: Vec<String>,
        max_order_usd: f64,
        limits: Limits,
        now_ms: u64,
    ) -> Result<(BotGrant, String), String> {
        let name = clean_name(name)?;
        if !max_order_usd.is_finite() || max_order_usd < 0.0 {
            return Err("the most one order may be worth must be a number, 0 or more".into());
        }
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        if grants.len() >= MAX_BOTS {
            return Err(format!(
                "the desk holds {MAX_BOTS} bots at most; remove one first"
            ));
        }
        let token = hl_core::random_hex(32);
        let coins: Vec<String> = coins
            .into_iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect();
        if let Some(e) = market_taken(&grants, None, mode, &coins) {
            return Err(e);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let grant = BotGrant {
            id,
            name,
            mode,
            coins,
            max_order_usd,
            max_leverage: 0,
            limits: Limits {
                unchecked: false,
                ..limits
            },
            strip_builder: false,
            created_ms: now_ms,
            world_epoch: 0,
            tape: None,
            chaos: false,
            ack_host_risk: false,
            run_in: false,
            latency: Default::default(),
            token_sha256: hash_token(&token),
            checklist_from_ms: 0,
            kept: Kept::default(),
        };
        grants.push(grant.clone());
        if let Err(e) = self.save(&grants) {
            grants.pop();
            return Err(e);
        }
        Ok((grant, token))
    }

    /// Sets what a bot may do beside its orders. None: no bot has that number.
    pub fn set_options(
        &self,
        id: u32,
        max_leverage: Option<u32>,
        strip_builder: Option<bool>,
        max_order_usd: Option<f64>,
        limits: Option<Limits>,
    ) -> Result<Option<BotGrant>, String> {
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        let mut next = grants.clone();
        let Some(grant) = next.iter_mut().find(|g| g.id == id) else {
            return Ok(None);
        };
        grant.max_leverage = max_leverage.unwrap_or(grant.max_leverage);
        grant.strip_builder = strip_builder.unwrap_or(grant.strip_builder);
        grant.max_order_usd = max_order_usd.unwrap_or(grant.max_order_usd);
        if let Some(limits) = limits {
            // a person has seen them
            grant.limits = Limits {
                unchecked: false,
                ..limits
            };
        }
        let changed = grant.clone();
        self.save(&next)?;
        *grants = next;
        Ok(Some(changed))
    }

    /// A bot's markets after it was made: none of them another bot's of its world. None: no bot has that number.
    pub fn set_coins(&self, id: u32, coins: Vec<String>) -> Result<Option<BotGrant>, String> {
        let coins: Vec<String> = coins
            .into_iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect();
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        let Some(mode) = grants.iter().find(|g| g.id == id).map(|g| g.mode) else {
            return Ok(None);
        };
        if let Some(e) = market_taken(&grants, Some(id), mode, &coins) {
            return Err(e);
        }
        let mut next = grants.clone();
        let grant = next.iter_mut().find(|g| g.id == id).expect("found above");
        grant.coins = coins;
        let changed = grant.clone();
        self.save(&next)?;
        *grants = next;
        Ok(Some(changed))
    }

    /// A new token for a bot: the one it had opens nothing from now on. Returns the grant and the
    /// token, which is not kept anywhere. None: no bot has that number.
    pub fn new_token(&self, id: u32) -> Result<Option<(BotGrant, String)>, String> {
        let token = hl_core::random_hex(32);
        let hash = hash_token(&token);
        Ok(self
            .update(id, |g| g.token_sha256 = hash)?
            .map(|grant| (grant, token)))
    }

    /// Changes a bot's grant as `change` says, and keeps it.
    pub fn update(
        &self,
        id: u32,
        change: impl FnOnce(&mut BotGrant),
    ) -> Result<Option<BotGrant>, String> {
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        let mut next = grants.clone();
        let Some(grant) = next.iter_mut().find(|g| g.id == id) else {
            return Ok(None);
        };
        change(grant);
        let changed = grant.clone();
        self.save(&next)?;
        *grants = next;
        Ok(Some(changed))
    }

    /// A person's Stop (`true`) or Resume (`false`), written to the file. Resume lets go of the stop of the day's loss
    /// too, and the loss is counted anew from there, as the bot's world counts it.
    pub fn keep_stop(&self, id: u32, stopped: bool) -> Result<Option<BotGrant>, String> {
        self.update(id, |g| {
            g.kept.by_person = stopped;
            g.kept.resumes += u64::from(!stopped);
            if !stopped && g.kept.day_loss {
                g.kept.day_loss = false;
                g.kept.lost_usd = 0.0;
            }
        })
    }

    /// What a bot's world says of its day: what it has lost so far, and whether that stopped it. Written when the
    /// loss moved by a hundredth of the bot's daily limit (a cent at least), or when the stop came; a bot with no
    /// daily limit has nothing to carry. The stop is only ever set here: a person lifts it ([`Self::keep_stop`]).
    /// `asked`: the bot as it was before its world was asked. A person's Resume, or a move to another world, that came
    /// between the question and this write is not undone by it: the next look says how it is now.
    /// `Ok(true)`: the file was written.
    pub fn keep_day(
        &self,
        asked: &BotGrant,
        day: u64,
        lost_usd: f64,
        stopped: bool,
    ) -> Result<bool, String> {
        let lost = (lost_usd.max(0.0) * 100.0).round() / 100.0;
        if !lost.is_finite() {
            return Ok(false);
        }
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        let mut next = grants.clone();
        let Some(grant) = next.iter_mut().find(|g| g.id == asked.id) else {
            return Ok(false);
        };
        if (grant.world_epoch, grant.kept.resumes) != (asked.world_epoch, asked.kept.resumes) {
            return Ok(false);
        }
        let (kept, limit) = (&mut grant.kept, grant.limits.max_day_loss_usd);
        let stop_known = kept.day_loss || !stopped;
        let step = (limit / 100.0).max(0.01);
        // a day with nothing lost after a day with nothing lost is nothing new
        let same_day = kept.day == day || (lost == 0.0 && kept.lost_usd == 0.0);
        let moved = !same_day || (kept.lost_usd - lost).abs() >= step;
        if stop_known && (limit <= 0.0 || !moved) {
            return Ok(false);
        }
        kept.day = day;
        kept.lost_usd = lost;
        kept.day_loss |= stopped;
        self.save(&next)?;
        *grants = next;
        Ok(true)
    }

    /// The first call says true: the caller starts what keeps the bots' days in the file, once a desk.
    pub fn keeper_starts(&self) -> bool {
        !self.keeper.swap(true, Ordering::SeqCst)
    }

    /// Moves a bot to another world and counts the move; the PAPER latency changes with no move.
    pub fn set_world(
        &self,
        id: u32,
        mode: Option<BotMode>,
        latency: Option<Latency>,
    ) -> Result<Option<BotGrant>, String> {
        self.set_world_and_tape(id, mode, latency, None)
    }

    /// Why a bot cannot go into `mode` with the markets it has, or with the one of its new recording: it is another
    /// bot's there. `None`: it can, or it moves nowhere.
    pub fn move_refusal(
        &self,
        id: u32,
        mode: Option<BotMode>,
        market: Option<&str>,
    ) -> Option<String> {
        let grants = self.grants.lock().ok()?;
        taken_there(&grants, id, mode, market)
    }

    /// [`Self::set_world`], for REPLAY with the recording (its name, its market): both are written or neither is.
    /// Another recording for a bot in REPLAY is a move of its own (counted).
    pub fn set_world_and_tape(
        &self,
        id: u32,
        mode: Option<BotMode>,
        latency: Option<Latency>,
        tape: Option<(&str, &str)>,
    ) -> Result<Option<BotGrant>, String> {
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        // a market is one bot's in a world, whatever way the bot came into it
        if let Some(e) = taken_there(&grants, id, mode, tape.map(|(_, market)| market)) {
            return Err(e);
        }
        let mut next = grants.clone();
        let Some(grant) = next.iter_mut().find(|g| g.id == id) else {
            return Ok(None);
        };
        if let Some((name, market)) = tape {
            let another = grant.tape.as_deref().is_some_and(|t| t != name);
            if grant.mode == BotMode::Replay && another {
                grant.world_epoch += 1;
            }
            grant.tape = Some(name.to_string());
            grant.coins = vec![market.to_string()];
        }
        if let Some(mode) = mode.filter(|m| *m != grant.mode) {
            grant.mode = mode;
            grant.world_epoch += 1;
            // the loss of a day is a world's: the other world counts its own. A person's stop goes with the bot
            grant.kept = Kept {
                by_person: grant.kept.by_person,
                ..Kept::default()
            };
        }
        grant.latency = latency.unwrap_or(grant.latency);
        let changed = grant.clone();
        self.save(&next)?;
        *grants = next;
        Ok(Some(changed))
    }

    /// A REPLAY bot's recording, and its one market.
    pub fn set_tape(&self, id: u32, tape: &str, coin: &str) -> Result<Option<BotGrant>, String> {
        self.set_world_and_tape(id, None, None, Some((tape, coin)))
    }

    /// A request of this bot goes in at the door; `None` while the bot is being moved to another world.
    pub fn pass(&self, id: u32) -> Option<Passing> {
        let mut door = self.door.lock().ok()?;
        if door.moving.contains(&id) {
            return None;
        }
        *door.passing.entry(id).or_default() += 1;
        Some(Passing {
            door: self.door.clone(),
            id,
        })
    }

    /// How many requests of this bot are inside the door now.
    pub fn passing(&self, id: u32) -> usize {
        let door = self.door.lock().ok();
        door.and_then(|door| door.passing.get(&id).copied())
            .unwrap_or(0)
    }

    /// Holds the bot at the door until what is returned is dropped; `None` when it is held already.
    pub fn hold(&self, id: u32) -> Option<Moving> {
        let mut door = self.door.lock().ok()?;
        door.moving.insert(id).then(|| Moving {
            door: self.door.clone(),
            id,
        })
    }

    pub fn remove(&self, id: u32) -> Result<bool, String> {
        let mut grants = self.grants.lock().map_err(|_| "bots lock poisoned")?;
        let before = grants.len();
        let kept: Vec<BotGrant> = grants.iter().filter(|g| g.id != id).cloned().collect();
        if kept.len() == before {
            return Ok(false);
        }
        self.save(&kept)?;
        *grants = kept;
        Ok(true)
    }

    pub fn list(&self) -> Vec<BotGrant> {
        self.grants.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// The bot a token belongs to; the hashes are compared in constant time.
    pub fn find(&self, presented: &str) -> Option<BotGrant> {
        let hash = hash_token(presented);
        let grants = self.grants.lock().ok()?;
        let mut found = None;
        for grant in grants.iter() {
            if crate::ext_api::constant_time_eq(grant.token_sha256.as_bytes(), hash.as_bytes()) {
                found = Some(grant.clone());
            }
        }
        found
    }
}

/// Another builder's code seen on the orders of a bot: its library put it there, and its fee is the user's money.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ForeignBuilder {
    pub address: String,
    pub fee_bps: f64,
    /// it went out with the orders (false: the token says to take it off)
    pub passed: bool,
    pub orders: u64,
}

type Builders = std::collections::HashMap<u32, ForeignBuilder>;

fn builders() -> &'static Mutex<Builders> {
    static SEEN: std::sync::OnceLock<Mutex<Builders>> = std::sync::OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(Builders::new()))
}

/// Counts the orders that came with another builder's code. True: this code, fee or treatment is new for the bot.
pub fn note_builder(bot: u32, seen: &ForeignBuilder) -> bool {
    let Ok(mut map) = builders().lock() else {
        return false;
    };
    match map.get_mut(&bot) {
        Some(known)
            if known.address == seen.address
                && known.fee_bps == seen.fee_bps
                && known.passed == seen.passed =>
        {
            known.orders += seen.orders;
            false
        }
        _ => {
            map.insert(bot, seen.clone());
            true
        }
    }
}

/// The last builder's code a bot's orders came with in this run.
pub fn builder_of(bot: u32) -> Option<ForeignBuilder> {
    builders().lock().ok()?.get(&bot).cloned()
}

/// What the account says to the bots' sockets (`core_bots.rs` writes, `hl_compat.rs` reads):
/// (bot, channel, the message as Hyperliquid writes it). One for the process, as the shared
/// market socket is.
pub fn feed() -> &'static tokio::sync::broadcast::Sender<(u32, &'static str, std::sync::Arc<str>)> {
    static FEED: std::sync::OnceLock<
        tokio::sync::broadcast::Sender<(u32, &'static str, std::sync::Arc<str>)>,
    > = std::sync::OnceLock::new();
    FEED.get_or_init(|| tokio::sync::broadcast::channel(1_024).0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("kerf-bots-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_bot_held_for_a_move_lets_no_request_in_and_the_ones_inside_are_counted() {
        let book = BotBook::open(&dir());
        let inside = book.pass(7).expect("the door is open");
        let second = book.pass(7).expect("and for a second request");
        assert_eq!(book.passing(7), 2);
        let hold = book.hold(7).expect("held");
        assert!(book.pass(7).is_none(), "no request gets in during the move");
        assert!(book.pass(8).is_some(), "another bot is not held");
        assert_eq!(book.passing(8), 0, "and its request has ended");
        assert!(book.hold(7).is_none(), "one move at a time");
        drop(inside);
        assert_eq!(book.passing(7), 1);
        drop(second);
        assert_eq!(book.passing(7), 0);
        drop(hold);
        assert!(book.pass(7).is_some(), "the door is open again");
    }

    /// (L-16) A person's stop and the stop of the daily loss are in the file, and so is what the bot had lost that
    /// day: a desk opened on the same folder reads them before any bot is let in. Resume takes both stops out.
    #[test]
    fn a_stop_and_the_days_loss_are_read_back_by_the_next_desk() {
        let d = dir();
        let limits = Limits {
            max_day_loss_usd: 50.0,
            ..Limits::default()
        };
        let id = {
            let book = BotBook::open(&d);
            let (bot, _) = book
                .create_with("mm", BotMode::Paper, Vec::new(), 0.0, limits, 1)
                .unwrap();
            assert!(bot.kept.is_nothing());
            let stopped = book.keep_stop(bot.id, true).unwrap().unwrap();
            assert!(stopped.kept.by_person);
            // the loss is written when it moved by a hundredth of the limit ($0.50 here), not on every look
            assert!(book.keep_day(&bot, 20_000, 12.0, false).unwrap());
            assert!(!book.keep_day(&bot, 20_000, 12.3, false).unwrap());
            assert!(book.keep_day(&bot, 20_000, 12.6, false).unwrap());
            // the stop of the limit is written at once, whatever the loss moved by
            assert!(book.keep_day(&bot, 20_000, 12.7, true).unwrap());
            assert!(!book.keep_day(&bot, 20_000, 12.7, true).unwrap());
            // and a look that finds the bot's world not stopped (a new process) does not lift it
            assert!(!book.keep_day(&bot, 20_000, 12.7, false).unwrap());
            bot.id
        };
        let text = std::fs::read_to_string(d.join(FILE)).unwrap();
        assert!(!text.contains("pause_all"), "{text}");
        let book = BotBook::open(&d);
        let kept = book.list()[0].kept.clone();
        let want = Kept {
            by_person: true,
            day_loss: true,
            day: 20_000,
            lost_usd: 12.7,
            ..Kept::default()
        };
        assert_eq!(kept, want);
        // a move to another world keeps the person's stop and leaves the day behind
        let moved = book
            .set_world(id, Some(BotMode::Live), None)
            .unwrap()
            .unwrap();
        assert_eq!(
            moved.kept,
            Kept {
                by_person: true,
                ..Kept::default()
            }
        );
        book.keep_day(&moved, 20_000, 3.0, true).unwrap();
        let resumed = book.keep_stop(id, false).unwrap().unwrap();
        // Resume lifts both stops, and the day's loss is counted anew from there
        assert_eq!(
            resumed.kept,
            Kept {
                day: 20_000,
                resumes: 1,
                ..Kept::default()
            }
        );
        // a bot with no daily limit has nothing to carry
        let (free, _) = book
            .create_with(
                "free",
                BotMode::Paper,
                vec!["BTC".into()],
                0.0,
                Limits::none(),
                1,
            )
            .unwrap();
        assert!(!book.keep_day(&free, 20_000, 99.0, false).unwrap());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// (L-16) "Could not read the file" is not "nobody is stopped": no bot is let in, and the file is kept for the
    /// person under another name instead of being written over by the next bot made.
    #[test]
    fn a_file_that_cannot_be_read_lets_no_bot_in_and_is_put_aside() {
        let d = dir();
        let token = {
            let book = BotBook::open(&d);
            let (bot, token) = book
                .create("mm", BotMode::Paper, Vec::new(), 0.0, 1)
                .unwrap();
            book.keep_stop(bot.id, true).unwrap();
            assert!(book.find(&token).is_some());
            token
        };
        let whole = std::fs::read_to_string(d.join(FILE)).unwrap();
        std::fs::write(d.join(FILE), &whole[..whole.len() / 2]).unwrap();
        let book = BotBook::open(&d);
        assert!(
            book.find(&token).is_none(),
            "half a file is no list of bots"
        );
        assert!(book.list().is_empty());
        let aside: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|name| name.starts_with("kerf-bots.json.unreadable-"))
            .collect();
        assert_eq!(aside.len(), 1, "{aside:?}");
        assert!(!d.join(FILE).exists());
        // a folder with no file at all is a new desk, not a broken one
        let fresh = dir();
        assert!(BotBook::open(&fresh).list().is_empty());
        assert_eq!(std::fs::read_dir(&fresh).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&fresh);
    }

    #[test]
    fn the_file_keeps_the_hash_and_never_the_token() {
        let d = dir();
        let book = BotBook::open(&d);
        let (grant, token) = book
            .create("mm", BotMode::Paper, vec!["BTC".into()], 500.0, 1)
            .unwrap();
        let text = std::fs::read_to_string(d.join(FILE)).unwrap();
        assert!(!text.contains(&token), "the token must not be on disk");
        assert!(text.contains(&grant.token_sha256));
        // a new book over the same folder finds the bot by its token
        let again = BotBook::open(&d);
        assert_eq!(again.find(&token).map(|g| g.id), Some(grant.id));
        assert!(again.find("nope").is_none());
        assert!(again.find(&format!("{token}0")).is_none());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_new_token_and_new_markets_after_the_bot_was_made() {
        let d = dir();
        let book = BotBook::open(&d);
        let (a, old) = book
            .create("a", BotMode::Paper, vec!["BTC".into()], 0.0, 1)
            .unwrap();
        book.create("b", BotMode::Paper, vec!["ETH".into()], 0.0, 2)
            .unwrap();
        let (_, new) = book.new_token(a.id).unwrap().unwrap();
        assert!(book.find(&old).is_none(), "the old token opens nothing");
        assert_eq!(book.find(&new).map(|g| g.id), Some(a.id));
        assert!(book.new_token(99).unwrap().is_none());
        // a market is still one bot's
        let taken = book.set_coins(a.id, vec!["eth".into()]).unwrap_err();
        assert!(taken.contains("already belongs to b"), "{taken}");
        // no list: every market but those named for another bot, so b keeps its ETH
        assert!(book.set_coins(a.id, vec![]).is_ok());
        assert!(book.set_coins(a.id, vec!["BTC".into()]).is_ok());
        let moved = book
            .set_coins(a.id, vec![" SOL ".into(), "BTC".into()])
            .unwrap()
            .unwrap();
        assert_eq!(moved.coins, vec!["SOL".to_string(), "BTC".to_string()]);
        assert_eq!(
            BotBook::open(&d).find(&new).unwrap().coins,
            moved.coins,
            "kept on disk"
        );
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_bot_is_not_moved_into_a_world_where_its_market_is_another_bots() {
        let d = dir();
        let book = BotBook::open(&d);
        let (a, _) = book
            .create("a", BotMode::Paper, vec!["ETH".into()], 0.0, 1)
            .unwrap();
        book.create("b", BotMode::Live, vec!["ETH".into(), "SOL".into()], 0.0, 2)
            .unwrap();
        let taken = book.set_world(a.id, Some(BotMode::Live), None).unwrap_err();
        assert!(taken.contains("ETH already belongs to b"), "{taken}");
        assert_eq!(
            BotBook::open(&d).list()[0].mode,
            BotMode::Paper,
            "not moved"
        );
        // a world with its market free takes it, and a move within its own world is no move
        assert!(book
            .set_world(a.id, Some(BotMode::Replay), None)
            .unwrap()
            .is_some());
        assert!(book.set_world(a.id, Some(BotMode::Replay), None).is_ok());
        let _ = std::fs::remove_dir_all(d);
    }

    /// (23.12, a real desk) A move into REPLAY that was refused, as the market of the recording is another bot's there,
    /// had already written that market and the recording: the bot stayed in PAPER with one market it never asked for.
    #[test]
    fn a_refused_move_leaves_the_bot_as_it_was_and_a_recording_comes_with_its_world() {
        let d = dir();
        let book = BotBook::open(&d);
        let create = |name: &str, mode, coins: &[&str]| {
            let coins = coins.iter().map(|c| c.to_string()).collect();
            book.create(name, mode, coins, 0.0, 1).unwrap().0.id
        };
        let on_disk = |id: u32| {
            let grant = BotBook::open(&d).list().into_iter().find(|g| g.id == id);
            grant.expect("kept")
        };
        let ra = create("ra", BotMode::Replay, &["BTC"]);
        book.set_tape(ra, "one.kl2", "BTC").unwrap();
        let pc = create("pc", BotMode::Paper, &[]);
        let into = |id: u32, name: &str, market: &str| {
            book.set_world_and_tape(id, Some(BotMode::Replay), None, Some((name, market)))
        };
        let taken = into(pc, "one.kl2", "BTC").unwrap_err();
        assert!(taken.contains("BTC already belongs to ra"), "{taken}");
        assert_eq!(
            book.move_refusal(pc, Some(BotMode::Replay), Some("BTC")),
            Some(taken)
        );
        let kept = on_disk(pc);
        assert_eq!(kept.mode, BotMode::Paper);
        assert_eq!((kept.coins, kept.tape), (vec![], None), "as it was");
        // a free market takes it, and that is one move
        let moved = into(pc, "two.kl2", "ETH").unwrap().unwrap();
        assert_eq!(moved.world_epoch, kept.world_epoch + 1);
        assert_eq!(moved.tape.as_deref(), Some("two.kl2"));
        assert_eq!(moved.coins, ["ETH"]);
        // another recording for a bot that is in REPLAY already: the same question
        assert!(into(pc, "one.kl2", "BTC").is_err());
        assert_eq!(on_disk(pc).tape.as_deref(), Some("two.kl2"));
        let again = into(pc, "three.kl2", "ETH").unwrap().unwrap();
        assert_eq!(again.world_epoch, moved.world_epoch + 1);
        // its own recording from the beginning is no move
        assert_eq!(
            into(pc, "three.kl2", "ETH").unwrap().unwrap().world_epoch,
            again.world_epoch
        );
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn bots_are_numbered_removed_and_limited() {
        let d = dir();
        let book = BotBook::open(&d);
        let (a, ta) = book.create("a", BotMode::Paper, vec![], 0.0, 1).unwrap();
        let (b, _) = book.create("b", BotMode::Live, vec![], 0.0, 2).unwrap();
        assert_eq!((a.id, b.id), (1, 2));
        assert!(book.remove(1).unwrap());
        assert!(!book.remove(1).unwrap());
        assert!(
            book.find(&ta).is_none(),
            "a removed bot's token stops working"
        );
        assert!(book.create(" ", BotMode::Paper, vec![], 0.0, 3).is_err());
        // a market that is named is one bot's; a bot with no list has the others, and a second one
        // is made beside it (owner 23.12: the second "Get the address" was refused, since no list
        // was every market)
        let on = |mode, coins: &[&str]| {
            let coins = coins.iter().map(|c| c.to_string()).collect();
            book.create("c", mode, coins, 0.0, 3)
        };
        assert!(on(BotMode::Live, &["ETH"]).is_ok(), "b has no list");
        assert!(on(BotMode::Live, &[]).is_ok(), "two bots with no list");
        let taken = on(BotMode::Live, &["SOL", "eth"]).unwrap_err();
        assert!(taken.contains("eth already belongs to c"), "{taken}");
        assert!(on(BotMode::Paper, &["BTC", "ETH"]).is_ok());
        assert!(on(BotMode::Paper, &["SOL", "eth"]).is_err());
        assert!(on(BotMode::Paper, &[]).is_ok());
        assert!(on(BotMode::Paper, &["SOL"]).is_ok());
        assert!(book
            .create("x", BotMode::Paper, vec![], f64::NAN, 3)
            .is_err());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn markets_of_a_grant_and_the_masked_path() {
        let g = BotGrant {
            id: 1,
            name: "x".into(),
            mode: BotMode::Paper,
            coins: vec!["btc".into()],
            max_order_usd: 0.0,
            max_leverage: 0,
            limits: Limits::default(),
            strip_builder: false,
            created_ms: 0,
            world_epoch: 0,
            tape: None,
            chaos: false,
            ack_host_risk: false,
            run_in: false,
            latency: Default::default(),
            token_sha256: String::new(),
            checklist_from_ms: 0,
            kept: Kept::default(),
        };
        assert!(g.coin_allowed("BTC") && !g.coin_allowed("ETH"));
        let masked = mask_path("/hl/0123456789abcdef/exchange");
        assert!(masked.starts_with("/hl/0123****") && masked.ends_with("/exchange"));
        assert!(!masked.contains("456789"));
        assert_eq!(mask_path("/api/state"), "/api/state");
    }

    fn markets(dex: &str, index: u32, coins: &[&str]) -> Vec<hl_core::hip3::Market> {
        let universe: Vec<serde_json::Value> = coins
            .iter()
            .map(|coin| serde_json::json!({ "szDecimals": 2, "name": coin, "maxLeverage": 10 }))
            .collect();
        hl_core::hip3::parse_dex_markets(
            dex,
            index,
            &serde_json::json!([{ "universe": universe }, []]),
            &hl_core::hip3::UserFeeRates::default(),
        )
        .unwrap()
    }

    /// BTC, ETH, kPEPE, the dex xyz (read) with XYZ100, the spot pair HYPE/USDC (`@107`) and a
    /// delisted OLD.
    fn universe() -> Universe {
        let mut all = markets("", 0, &["BTC", "ETH", "kPEPE", "OLD"]);
        all.extend(markets("xyz", 1, &["xyz:XYZ100"]));
        let mut spot = all[0].clone();
        spot.kind = hl_core::hip3::MarketKind::Spot;
        spot.coin = "@107".into();
        spot.name = "HYPE/USDC".into();
        spot.base = "HYPE".into();
        spot.quote = "USDC".into();
        all.push(spot);
        all.iter_mut()
            .find(|m| m.coin == "OLD")
            .unwrap()
            .is_delisted = true;
        let mut universe = Universe::from_markets(all);
        universe.dexs = ["", "xyz"]
            .iter()
            .enumerate()
            .map(|(index, name)| hl_core::hip3::DexInfo {
                name: name.to_string(),
                full_name: name.to_uppercase(),
                deployer: None,
                index: index as u32,
                loaded: true,
            })
            .collect();
        universe
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// Two markets that differ by the case of letters alone are two markets: a bot let onto one is not on the other.
    /// Every other name is still read whatever case it was written in.
    #[test]
    fn two_markets_that_differ_by_case_alone_are_told_apart() {
        assert!(
            same_market("kTWIN89", "KTWIN89"),
            "one market: the case of letters is not read"
        );
        let all = markets("", 0, &["BTC", "kTWIN89", "KTWIN89"]);
        note_markets(&Universe::from_markets(all));
        assert!(same_market("kTWIN89", "kTWIN89"));
        assert!(!same_market("kTWIN89", "KTWIN89"), "another market");
        assert!(same_market("btc", "BTC") && same_market("xyz:xyz100", "xyz:XYZ100"));
    }

    #[test]
    fn a_market_name_is_kept_in_the_exchanges_spelling_whatever_case_it_was_written_in() {
        let universe = universe();
        let coins = exact_coins(
            names(&[
                " btc ",
                "Eth",
                "KPEPE",
                "XYZ:XYZ100",
                "hype/usdc",
                "@107",
                "BTC",
                "",
            ]),
            &universe,
        )
        .unwrap();
        assert_eq!(coins, ["BTC", "ETH", "kPEPE", "xyz:XYZ100", "@107"]);
        assert_eq!(
            exact_coin("xyz:xyz100", &universe).as_deref(),
            Some("xyz:XYZ100")
        );
        // a perp is never found by the name of a spot pair, nor a pair by its base alone
        assert_eq!(exact_coin("HYPE", &universe), None);
    }

    /// (LEDGER 33) A name of characters that draw nothing went through: a zero-width space, a soft hyphen, a filler.
    /// The bot stood in the list, in the journal and in the log under an empty place. It is refused in the words of
    /// an empty name; a name with something to see in it is kept as it was written.
    #[test]
    fn a_name_nobody_can_see_is_no_name() {
        let unseen = [
            "\u{200B}",
            "\u{200B}\u{200C}\u{200D}",
            " \u{00AD}\u{2060} ",
            "\u{FEFF}",
            "\u{3164}\u{115F}\u{1160}\u{FFA0}",
            "\u{2800}\u{2800}",
            "\u{180E}\u{034F}",
            "\u{2063}\u{FE0F}",
            "\u{E0041}\u{E0042}",
            "\u{00A0}\u{200B}\u{3000}",
        ];
        for raw in unseen {
            let answer = clean_name(raw);
            println!(
                "PPV_REACHED a name of {:?}: {answer:?}",
                raw.escape_unicode().to_string()
            );
            assert_eq!(
                answer,
                Err("a bot needs a name".to_string()),
                "{:?}",
                raw.escape_unicode().to_string()
            );
        }
        // forty that draw nothing and then a letter: the letter is past the length, what is kept shows nothing
        let long = format!("{}a", "\u{200B}".repeat(NAME_LONGEST));
        assert_eq!(clean_name(&long), Err("a bot needs a name".to_string()));
        // something to see: kept as written (an emoji with its variation selector, a name with a joiner inside)
        for raw in [
            "mm",
            "a\u{200B}",
            "\u{2764}\u{FE0F}",
            "\u{0645}\u{200D}\u{0645}",
            "x y",
        ] {
            assert_eq!(clean_name(raw).as_deref(), Ok(raw));
        }
        assert_eq!(clean_name("   "), Err("a bot needs a name".to_string()));
    }

    #[test]
    fn a_name_that_is_no_market_is_refused_in_words_and_nothing_is_kept() {
        let universe = universe();
        assert_eq!(
            exact_coins(names(&["BTCC"]), &universe).unwrap_err(),
            "“BTCC” is not a Hyperliquid market"
        );
        assert_eq!(
            exact_coins(names(&["BTC", "BTCC", "ETH-PERP", "xyz:NOPE"]), &universe).unwrap_err(),
            "“BTCC”, “ETH-PERP” and “xyz:NOPE” are not Hyperliquid markets"
        );
        assert_eq!(
            exact_coins(names(&["old", "BTCC"]), &universe).unwrap_err(),
            "“BTCC” is not a Hyperliquid market; “old” is delisted on Hyperliquid"
        );
    }

    #[test]
    fn before_the_market_list_is_read_the_names_stay_as_written() {
        // a first start with no connection: nothing to check against, nothing refused
        let empty = Universe::default();
        assert_eq!(
            exact_coins(names(&["btcc", " xyz:XYZ100 "]), &empty).unwrap(),
            ["btcc", "xyz:XYZ100"]
        );
        // a HIP-3 dex whose list has not come yet: its names wait for it, the main dex is checked
        let mut universe = universe();
        universe.dexs[1].loaded = false;
        assert_eq!(
            exact_coins(names(&["XYZ:XYZ200", "btc"]), &universe).unwrap(),
            ["XYZ:XYZ200", "BTC"]
        );
        assert!(exact_coins(names(&["BTCC"]), &universe).is_err());
    }
}

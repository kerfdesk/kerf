// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Local extension modules: `*.kerf.json` files in an `extensions/` folder.
//!
//! A module can add
//!
//! * radar rules: conditions over every market the Edge Radar scans ("any HIP-3 market with
//!   |mark - oracle| > 35 bps and more than $2M of daily volume"). A market that starts matching is
//!   highlighted, raises an alert (optionally with a sound) and goes out on the local automation
//!   stream as a `radar_signal` event;
//! * presets: pairs, ladders and Guard threshold sets that show up in the preset lists of the
//!   existing screens.
//!
//! Modules are plain data. Nothing in them is executed, they cannot reach the network and they
//! cannot place orders. Files are size-limited and validated; a broken one shows its error in
//! Setup and is skipped.

use hl_engines::radar::{MarketFacts, OiFlag};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Schema version a module declares in `kerf_extension`.
pub const SCHEMA_VERSION: u64 = 1;
pub const MAX_FILES: usize = 64;
pub const MAX_FILE_BYTES: u64 = 256 * 1024;
pub const MAX_RULES: usize = 32;
pub const MAX_CONDITIONS: usize = 8;
pub const MAX_PRESETS: usize = 50;
/// Rule hits shown at once.
pub const MAX_HITS: usize = 30;
const DEFAULT_COOLDOWN_S: u64 = 300;
/// The longest cooldown a rule may ask for: 7 days.
pub const MAX_COOLDOWN_S: u64 = 7 * 24 * 3600;

/// Where modules are looked for: `extensions/` next to the executable and next to the config
/// (when that is somewhere else), without duplicates.
pub fn default_dirs(config_path: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        dirs.push(dir.join("extensions"));
    }
    let config_dir = match config_path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let candidate = config_dir.join("extensions");
    let same = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    };
    if !dirs.iter().any(|d| same(d, &candidate)) {
        dirs.push(candidate);
    }
    dirs
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    Gt,
    Gte,
    Lt,
    Lte,
    Eq,
    Ne,
    /// |field| > value
    AbsGt,
    /// |field| < value
    AbsLt,
    /// the field (a string) is one of the listed values
    In,
}

/// The fields a rule can test (see [`MarketFacts`]).
pub const FIELDS: [&str; 15] = [
    "coin",
    "dex",
    "hip3",
    "growth_mode",
    "iso",
    "mark",
    "oracle",
    "mid",
    "dislocation_bps",
    "funding_apr_pct",
    "volume_usd",
    "oi_usd",
    "spread_bps",
    "oi_flag",
    "abs_dislocation_bps",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Condition {
    pub field: String,
    pub op: Op,
    pub value: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    #[default]
    Info,
    Warn,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RadarRule {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub level: Level,
    #[serde(default)]
    pub sound: bool,
    /// A market that matched is signalled again only after this long.
    #[serde(default = "default_cooldown")]
    pub cooldown_s: u64,
    /// Every condition must hold.
    pub when: Vec<Condition>,
}

fn default_cooldown() -> u64 {
    DEFAULT_COOLDOWN_S
}

enum Field {
    Num(f64),
    Bool(bool),
    Text(String),
    Missing,
}

fn field(facts: &MarketFacts, name: &str) -> Field {
    let num = |v: Option<f64>| {
        v.filter(|x| x.is_finite())
            .map(Field::Num)
            .unwrap_or(Field::Missing)
    };
    match name {
        "coin" => Field::Text(facts.coin.clone()),
        "dex" => Field::Text(facts.dex.clone()),
        "hip3" => Field::Bool(facts.hip3),
        "growth_mode" => Field::Bool(facts.growth_mode),
        "iso" => Field::Bool(facts.iso),
        "mark" => num(Some(facts.mark)),
        "oracle" => num(Some(facts.oracle)),
        "mid" => num(facts.mid),
        "dislocation_bps" => num(facts.dislocation_bps),
        "abs_dislocation_bps" => num(facts.dislocation_bps.map(f64::abs)),
        "funding_apr_pct" => num(Some(facts.funding_apr_pct)),
        "volume_usd" => num(Some(facts.volume_usd)),
        "oi_usd" => num(Some(facts.oi_usd)),
        "spread_bps" => num(facts.spread_bps),
        "oi_flag" => Field::Text(match facts.oi_flag {
            Some(OiFlag::Cap) => "CAP".into(),
            Some(OiFlag::Stress) => "OI STRESS".into(),
            None => String::new(),
        }),
        _ => Field::Missing,
    }
}

impl Condition {
    /// A condition that cannot work is refused when the module loads, not when it runs.
    fn validate(&self) -> Result<(), String> {
        if !FIELDS.contains(&self.field.as_str()) {
            return Err(format!(
                "unknown field '{}' (one of: {})",
                self.field,
                FIELDS.join(", ")
            ));
        }
        let numeric = !matches!(
            self.field.as_str(),
            "coin" | "dex" | "hip3" | "growth_mode" | "iso" | "oi_flag"
        );
        let boolean = matches!(self.field.as_str(), "hip3" | "growth_mode" | "iso");
        match self.op {
            Op::Gt | Op::Gte | Op::Lt | Op::Lte | Op::AbsGt | Op::AbsLt if !numeric => {
                Err(format!(
                    "'{:?}' needs a numeric field, '{}' is not",
                    self.op, self.field
                ))
            }
            Op::Gt | Op::Gte | Op::Lt | Op::Lte | Op::AbsGt | Op::AbsLt
                if !self.value.as_f64().is_some_and(f64::is_finite) =>
            {
                Err(format!("'{}' needs a number to compare with", self.field))
            }
            Op::Eq | Op::Ne if boolean && !self.value.is_boolean() => {
                Err(format!("'{}' is true or false", self.field))
            }
            Op::Eq | Op::Ne if numeric && !self.value.is_number() => {
                Err(format!("'{}' compares with a number", self.field))
            }
            Op::Eq | Op::Ne if !numeric && !boolean && !self.value.is_string() => {
                Err(format!("'{}' compares with a text", self.field))
            }
            Op::In if numeric || boolean => {
                Err(format!("'in' needs a text field, '{}' is not", self.field))
            }
            Op::In
                if !self
                    .value
                    .as_array()
                    .is_some_and(|list| list.iter().all(Value::is_string)) =>
            {
                Err(format!("'in' needs a list of texts for '{}'", self.field))
            }
            _ => Ok(()),
        }
    }

    fn holds(&self, facts: &MarketFacts) -> bool {
        let target = self.value.as_f64();
        match (field(facts, &self.field), self.op) {
            (Field::Missing, _) => false,
            (Field::Num(v), Op::Gt) => target.is_some_and(|t| v > t),
            (Field::Num(v), Op::Gte) => target.is_some_and(|t| v >= t),
            (Field::Num(v), Op::Lt) => target.is_some_and(|t| v < t),
            (Field::Num(v), Op::Lte) => target.is_some_and(|t| v <= t),
            (Field::Num(v), Op::AbsGt) => target.is_some_and(|t| v.abs() > t),
            (Field::Num(v), Op::AbsLt) => target.is_some_and(|t| v.abs() < t),
            (Field::Num(v), Op::Eq) => target.is_some_and(|t| v == t),
            (Field::Num(v), Op::Ne) => target.is_some_and(|t| v != t),
            (Field::Bool(v), Op::Eq) => self.value.as_bool() == Some(v),
            (Field::Bool(v), Op::Ne) => self.value.as_bool() == Some(!v),
            (Field::Text(v), Op::Eq) => self.value.as_str() == Some(v.as_str()),
            (Field::Text(v), Op::Ne) => self.value.as_str() != Some(v.as_str()),
            (Field::Text(v), Op::In) => self
                .value
                .as_array()
                .is_some_and(|list| list.iter().any(|x| x.as_str() == Some(v.as_str()))),
            _ => false,
        }
    }
}

impl RadarRule {
    fn validate(&self) -> Result<(), String> {
        if self.id.trim().is_empty() || self.label.trim().is_empty() {
            return Err("every rule needs an id and a label".into());
        }
        if self.when.is_empty() || self.when.len() > MAX_CONDITIONS {
            return Err(format!(
                "rule '{}': between 1 and {MAX_CONDITIONS} conditions",
                self.id
            ));
        }
        if self.cooldown_s > MAX_COOLDOWN_S {
            return Err(format!(
                "rule '{}': cooldown_s is at most {MAX_COOLDOWN_S} (7 days)",
                self.id
            ));
        }
        for condition in &self.when {
            condition
                .validate()
                .map_err(|e| format!("rule '{}': {e}", self.id))?;
        }
        Ok(())
    }

    pub fn matches(&self, facts: &MarketFacts) -> bool {
        self.when.iter().all(|c| c.holds(facts))
    }
}

/// What a rule hit shows: the values its conditions looked at.
fn hit_summary(rule: &RadarRule, facts: &MarketFacts) -> String {
    let mut parts: Vec<String> = Vec::new();
    for condition in &rule.when {
        let text = match field(facts, &condition.field) {
            Field::Num(v) => match condition.field.as_str() {
                "dislocation_bps" | "abs_dislocation_bps" => {
                    format!("mark-oracle {:+.1} bps", facts.dislocation_bps.unwrap_or(v))
                }
                "spread_bps" => format!("spread {v:.1} bps"),
                "funding_apr_pct" => format!("funding {v:+.1}% APR"),
                "volume_usd" => format!("vol ${}", compact(v)),
                "oi_usd" => format!("OI ${}", compact(v)),
                other => format!("{other} {v}"),
            },
            Field::Text(v) if condition.field == "oi_flag" && !v.is_empty() => v,
            _ => continue,
        };
        if !parts.contains(&text) {
            parts.push(text);
        }
    }
    parts.join(" · ")
}

fn compact(v: f64) -> String {
    let a = v.abs();
    if a >= 1e9 {
        format!("{:.1}B", v / 1e9)
    } else if a >= 1e6 {
        format!("{:.1}M", v / 1e6)
    } else if a >= 1e3 {
        format!("{:.0}k", v / 1e3)
    } else {
        format!("{v:.0}")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Presets {
    /// `{ name, leg_a, leg_b, long_spread, usd_per_leg, beta }`
    #[serde(default)]
    pub pairs: Vec<Value>,
    /// `{ name, is_buy, orders, start_bps, end_bps, profile, skew, total_usd | risk_usd }`
    #[serde(default)]
    pub ladders: Vec<Value>,
    /// `{ name, config: { ...Guard thresholds... } }`
    #[serde(default)]
    pub guard_profiles: Vec<Value>,
}

fn validate_presets(presets: &Presets) -> Result<(), String> {
    for (kind, list, required) in [
        ("pair", &presets.pairs, &["name", "leg_a", "leg_b"][..]),
        (
            "ladder",
            &presets.ladders,
            &["name", "orders", "start_bps", "end_bps", "profile"][..],
        ),
        (
            "guard profile",
            &presets.guard_profiles,
            &["name", "config"][..],
        ),
    ] {
        if list.len() > MAX_PRESETS {
            return Err(format!("at most {MAX_PRESETS} {kind} presets"));
        }
        for preset in list {
            let object = preset
                .as_object()
                .ok_or(format!("every {kind} preset is an object"))?;
            for key in required {
                if !object.contains_key(*key) {
                    return Err(format!(
                        "{kind} preset {} lacks '{key}'",
                        object.get("name").and_then(Value::as_str).unwrap_or("?")
                    ));
                }
            }
        }
    }
    for preset in &presets.ladders {
        let profile = preset["profile"].as_str().unwrap_or_default();
        if !matches!(profile, "flat" | "exponential" | "front_loaded") {
            return Err(format!(
                "ladder preset profile '{profile}' is not flat, exponential or front_loaded"
            ));
        }
    }
    for preset in &presets.guard_profiles {
        let config = &preset["config"];
        if !config.is_object() {
            return Err("a guard profile's config is an object of thresholds".into());
        }
        // Thresholds only: the result must still be a valid Guard config.
        let mut merged = serde_json::to_value(hl_engines::hip3_guard::GuardConfig::default())
            .map_err(|e| e.to_string())?;
        for (key, value) in config
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| !key.starts_with('$'))
        {
            if merged.get(key).is_none() {
                return Err(format!("unknown Guard setting '{key}'"));
            }
            merged[key] = value.clone();
        }
        serde_json::from_value::<hl_engines::hip3_guard::GuardConfig>(merged)
            .map_err(|e| format!("guard profile: {e}"))?;
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
struct ModuleFile {
    kerf_extension: u64,
    #[serde(default)]
    id: Option<String>,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    radar_rules: Vec<RadarRule>,
    #[serde(default)]
    presets: Presets,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ExtensionModule {
    pub id: String,
    pub name: String,
    pub description: String,
    pub file: String,
    pub enabled: bool,
    /// why the file could not be used (it is then skipped)
    pub error: Option<String>,
    pub rules: Vec<RadarRule>,
    pub presets: Presets,
}

pub fn parse_module(
    text: &str,
    file_stem: &str,
) -> Result<(String, String, String, Vec<RadarRule>, Presets), String> {
    let raw: ModuleFile =
        serde_json::from_str(text).map_err(|e| format!("not a valid module: {e}"))?;
    if raw.kerf_extension != SCHEMA_VERSION {
        return Err(format!(
            "kerf_extension {} is not supported (this KERF reads version {SCHEMA_VERSION})",
            raw.kerf_extension
        ));
    }
    let id = raw
        .id
        .filter(|i| !i.trim().is_empty())
        .unwrap_or_else(|| file_stem.to_string());
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        || id.len() > 64
    {
        return Err(format!(
            "module id '{id}': letters, digits, '-', '_' and '.' only (at most 64)"
        ));
    }
    if raw.radar_rules.len() > MAX_RULES {
        return Err(format!("at most {MAX_RULES} radar rules per module"));
    }
    let mut seen = std::collections::HashSet::new();
    for rule in &raw.radar_rules {
        rule.validate()?;
        if !seen.insert(rule.id.clone()) {
            return Err(format!("rule id '{}' is used twice", rule.id));
        }
    }
    validate_presets(&raw.presets)?;
    Ok((id, raw.name, raw.description, raw.radar_rules, raw.presets))
}

/// Every module found in `dirs`.
#[derive(Debug, Clone, Default)]
pub struct ExtensionSet {
    pub dirs: Vec<PathBuf>,
    pub modules: Vec<ExtensionModule>,
}

impl ExtensionSet {
    /// Reads every `*.kerf.json` in `dirs` (missing folders are fine). Modules listed in
    /// `disabled` are loaded but switched off.
    pub fn load(dirs: &[PathBuf], disabled: &[String]) -> ExtensionSet {
        let mut files: Vec<PathBuf> = Vec::new();
        for dir in dirs {
            let Ok(entries) = std::fs::read_dir(dir) else {
                continue;
            };
            let mut found: Vec<PathBuf> = entries
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.to_string_lossy().ends_with(".kerf.json") && p.is_file())
                .collect();
            found.sort();
            files.extend(found);
        }
        let mut modules: Vec<ExtensionModule> = Vec::new();
        for path in files.into_iter().take(MAX_FILES) {
            let file = path.display().to_string();
            let stem = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("module")
                .trim_end_matches(".kerf.json")
                .to_string();
            let parsed = match std::fs::metadata(&path) {
                Ok(meta) if meta.len() > MAX_FILE_BYTES => {
                    Err(format!("larger than {} KiB", MAX_FILE_BYTES / 1024))
                }
                Ok(_) => std::fs::read_to_string(&path)
                    .map_err(|e| e.to_string())
                    .and_then(|text| parse_module(&text, &stem)),
                Err(e) => Err(e.to_string()),
            };
            let module = match parsed {
                Ok((id, name, description, rules, presets)) => {
                    let duplicate = modules.iter().any(|m| m.id == id && m.error.is_none());
                    ExtensionModule {
                        enabled: !disabled.contains(&id) && !duplicate,
                        error: duplicate
                            .then(|| format!("another module already uses the id '{id}'")),
                        id,
                        name,
                        description,
                        file,
                        rules,
                        presets,
                    }
                }
                Err(error) => ExtensionModule {
                    id: stem.clone(),
                    name: stem,
                    description: String::new(),
                    file,
                    enabled: false,
                    error: Some(error),
                    rules: Vec::new(),
                    presets: Presets::default(),
                },
            };
            modules.push(module);
        }
        ExtensionSet {
            dirs: dirs.to_vec(),
            modules,
        }
    }

    fn active(&self) -> impl Iterator<Item = &ExtensionModule> {
        self.modules
            .iter()
            .filter(|m| m.enabled && m.error.is_none())
    }

    /// The radar rules of the enabled modules, tagged with their module id.
    pub fn rules(&self) -> Vec<(String, RadarRule)> {
        self.active()
            .flat_map(|m| m.rules.iter().map(|r| (m.id.clone(), r.clone())))
            .collect()
    }

    /// Presets of the enabled modules, each tagged with its module.
    pub fn presets(&self) -> Value {
        // `$comment`-style keys are notes, not settings: dropped here
        let tag = |m: &ExtensionModule, list: &[Value]| -> Vec<Value> {
            list.iter()
                .map(|p| {
                    let mut p = p.clone();
                    if let Some(object) = p.as_object_mut() {
                        object.retain(|key, _| !key.starts_with('$'));
                        if let Some(config) =
                            object.get_mut("config").and_then(Value::as_object_mut)
                        {
                            config.retain(|key, _| !key.starts_with('$'));
                        }
                    }
                    p["module"] = json!(m.name);
                    p
                })
                .collect()
        };
        let mut pairs = Vec::new();
        let mut ladders = Vec::new();
        let mut guard = Vec::new();
        for m in self.active() {
            pairs.extend(tag(m, &m.presets.pairs));
            ladders.extend(tag(m, &m.presets.ladders));
            guard.extend(tag(m, &m.presets.guard_profiles));
        }
        json!({ "pairs": pairs, "ladders": ladders, "guard_profiles": guard })
    }

    /// The list Setup shows.
    pub fn view(&self) -> Value {
        json!({
            "dirs": self.dirs.iter().map(|d| d.display().to_string()).collect::<Vec<_>>(),
            "modules": self.modules.iter().map(|m| json!({
                "id": m.id, "name": m.name, "description": m.description, "file": m.file,
                "enabled": m.enabled, "error": m.error,
                "rules": m.rules.len(),
                "presets": m.presets.pairs.len() + m.presets.ladders.len() + m.presets.guard_profiles.len(),
            })).collect::<Vec<_>>(),
        })
    }

    pub fn active_ids(&self) -> Vec<String> {
        self.active().map(|m| m.id.clone()).collect()
    }
}

/// A market matching a rule right now.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RuleHit {
    pub module: String,
    pub rule: String,
    pub label: String,
    pub coin: String,
    pub level: Level,
    pub sound: bool,
    pub since_ms: u64,
    pub summary: String,
}

/// Evaluates the rules once a second; a market that starts matching fires once, then again
/// only after the rule's cooldown.
#[derive(Debug, Default)]
pub struct RuleEngine {
    rules: Vec<(String, RadarRule)>,
    /// (rule index, coin) currently matching
    active: HashMap<(usize, String), RuleHit>,
    /// (rule index, coin) -> when it last fired
    fired: HashMap<(usize, String), u64>,
}

impl RuleEngine {
    pub fn new(rules: Vec<(String, RadarRule)>) -> Self {
        RuleEngine {
            rules,
            active: HashMap::new(),
            fired: HashMap::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    pub fn rule_count(&self) -> usize {
        self.rules.len()
    }

    /// Returns the hits that fire now (new matches outside their cooldown).
    pub fn evaluate(&mut self, facts: &[MarketFacts], now_ms: u64) -> Vec<RuleHit> {
        let mut fired = Vec::new();
        let mut still: HashMap<(usize, String), RuleHit> = HashMap::new();
        for (index, (module, rule)) in self.rules.iter().enumerate() {
            for market in facts.iter().filter(|f| rule.matches(f)) {
                let key = (index, market.coin.clone());
                let hit = match self.active.remove(&key) {
                    Some(mut hit) => {
                        hit.summary = hit_summary(rule, market);
                        hit
                    }
                    None => {
                        let hit = RuleHit {
                            module: module.clone(),
                            rule: rule.id.clone(),
                            label: rule.label.clone(),
                            coin: market.coin.clone(),
                            level: rule.level,
                            sound: rule.sound,
                            since_ms: now_ms,
                            summary: hit_summary(rule, market),
                        };
                        let cooling = self.fired.get(&key).is_some_and(|t| {
                            now_ms.saturating_sub(*t) < rule.cooldown_s.saturating_mul(1000)
                        });
                        if !cooling {
                            self.fired.insert(key.clone(), now_ms);
                            fired.push(hit.clone());
                        }
                        hit
                    }
                };
                still.insert(key, hit);
            }
        }
        self.active = still;
        // Forget cooldowns that are over (bounded by rules x markets either way).
        let rules = &self.rules;
        self.fired.retain(|(index, _), t| {
            rules
                .get(*index)
                .is_some_and(|(_, r)| now_ms.saturating_sub(*t) < r.cooldown_s.saturating_mul(1000))
        });
        fired
    }

    /// Current matches, newest first.
    pub fn hits(&self) -> Vec<RuleHit> {
        let mut hits: Vec<RuleHit> = self.active.values().cloned().collect();
        hits.sort_by(|a, b| b.since_ms.cmp(&a.since_ms).then(a.coin.cmp(&b.coin)));
        hits.truncate(MAX_HITS);
        hits
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WEEKEND: &str = r#"{
        "kerf_extension": 1,
        "id": "weekend-dislocation-alert",
        "name": "Weekend dislocation alert",
        "description": "HIP-3 markets trading far from their oracle with real volume",
        "$comment": "unknown keys such as this one are ignored",
        "radar_rules": [{
            "id": "hip3-dislocation", "label": "HIP-3 |mark - oracle| > 35 bps", "level": "warn", "sound": true, "cooldown_s": 60,
            "when": [
                { "field": "hip3", "op": "eq", "value": true },
                { "field": "dislocation_bps", "op": "abs_gt", "value": 35 },
                { "field": "volume_usd", "op": "gt", "value": 2000000 }
            ]
        }],
        "presets": {
            "pairs": [{ "name": "NVDA xyz vs flx", "leg_a": "xyz:NVDA", "leg_b": "flx:NVDA", "long_spread": true, "usd_per_leg": 250 }],
            "ladders": [{ "name": "Wick catcher", "is_buy": true, "orders": 8, "start_bps": 20, "end_bps": 250, "profile": "exponential" }],
            "guard_profiles": [{ "name": "Ultra strict", "config": { "oracle_trip_pct": 0.4, "cross_deployer": true } }]
        }
    }"#;

    fn facts(coin: &str, hip3: bool, dislocation: f64, volume: f64) -> MarketFacts {
        MarketFacts {
            coin: coin.into(),
            dex: coin
                .split_once(':')
                .map(|(d, _)| d.to_string())
                .unwrap_or_default(),
            hip3,
            growth_mode: hip3,
            iso: false,
            mark: 100.0 * (1.0 + dislocation / 10_000.0),
            oracle: 100.0,
            mid: Some(100.0),
            dislocation_bps: Some(dislocation),
            funding_apr_pct: 12.0,
            volume_usd: volume,
            oi_usd: 1e6,
            spread_bps: Some(2.0),
            oi_flag: None,
        }
    }

    #[test]
    fn example_module_parses_and_matches() {
        let (id, name, _, rules, presets) = parse_module(WEEKEND, "file").unwrap();
        assert_eq!(
            (id.as_str(), name.as_str()),
            ("weekend-dislocation-alert", "Weekend dislocation alert")
        );
        assert_eq!(
            (
                presets.pairs.len(),
                presets.ladders.len(),
                presets.guard_profiles.len()
            ),
            (1, 1, 1)
        );
        let rule = &rules[0];
        assert!(rule.matches(&facts("xyz:NVDA", true, 41.0, 3e6)));
        assert!(
            rule.matches(&facts("xyz:NVDA", true, -36.0, 3e6)),
            "|mark - oracle| counts both ways"
        );
        assert!(
            !rule.matches(&facts("xyz:NVDA", true, 30.0, 3e6)),
            "inside 35 bps"
        );
        assert!(
            !rule.matches(&facts("xyz:NVDA", true, 50.0, 1e6)),
            "too little volume"
        );
        assert!(!rule.matches(&facts("BTC", false, 50.0, 3e9)), "not HIP-3");
        let summary = hit_summary(rule, &facts("xyz:NVDA", true, 41.0, 3e6));
        assert!(
            summary.contains("+41.0 bps") && summary.contains("vol $3.0M"),
            "{summary}"
        );
    }

    /// The example in examples/extensions has to keep loading.
    #[test]
    fn the_shipped_example_module_is_valid() {
        let text = include_str!("../../../examples/extensions/weekend-dislocation-alert.kerf.json");
        let (id, _, _, rules, presets) = parse_module(text, "weekend-dislocation-alert").unwrap();
        assert_eq!(id, "weekend-dislocation-alert");
        assert_eq!(rules.len(), 2);
        assert_eq!(
            (
                presets.pairs.len(),
                presets.ladders.len(),
                presets.guard_profiles.len()
            ),
            (1, 1, 1)
        );
        let crowded = rules.iter().find(|r| r.id == "crowded-squeeze").unwrap();
        let mut hot = facts("xyz:HOOD", true, -40.0, 1e5);
        hot.oi_flag = Some(OiFlag::Stress);
        assert!(crowded.matches(&hot));
        hot.oi_flag = None;
        assert!(!crowded.matches(&hot));
    }

    #[test]
    fn broken_modules_are_refused() {
        let cases = [
            (r#"{"kerf_extension": 2, "name": "x"}"#, "not supported"),
            (
                r#"{"kerf_extension": 1, "name": "x", "radar_rules": [{"id": "r", "label": "l", "when": [{"field": "price_of_tea", "op": "gt", "value": 1}]}]}"#,
                "unknown field",
            ),
            (
                r#"{"kerf_extension": 1, "name": "x", "radar_rules": [{"id": "r", "label": "l", "when": [{"field": "hip3", "op": "gt", "value": 1}]}]}"#,
                "numeric field",
            ),
            (
                r#"{"kerf_extension": 1, "name": "x", "radar_rules": [{"id": "r", "label": "l", "when": []}]}"#,
                "conditions",
            ),
            (
                r#"{"kerf_extension": 1, "name": "x", "presets": {"ladders": [{"name": "l", "orders": 3, "start_bps": 1, "end_bps": 9, "profile": "zigzag"}]}}"#,
                "profile",
            ),
            (
                r#"{"kerf_extension": 1, "name": "x", "presets": {"guard_profiles": [{"name": "g", "config": {"self_destruct": true}}]}}"#,
                "unknown Guard setting",
            ),
            (
                r#"{"kerf_extension": 1, "id": "../evil", "name": "x"}"#,
                "letters, digits",
            ),
            ("not json at all", "not a valid module"),
        ];
        for (text, expected) in cases {
            let error = parse_module(text, "f").unwrap_err();
            assert!(error.contains(expected), "{text}\n-> {error}");
        }
    }

    #[test]
    fn rule_fires_once_per_episode() {
        let (_, _, _, rules, _) = parse_module(WEEKEND, "f").unwrap();
        let mut engine = RuleEngine::new(
            rules
                .into_iter()
                .map(|r| ("weekend".to_string(), r))
                .collect(),
        );
        let hot = vec![
            facts("xyz:NVDA", true, 41.0, 3e6),
            facts("xyz:TSLA", true, 10.0, 3e6),
        ];
        let fired = engine.evaluate(&hot, 1_000);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].coin, "xyz:NVDA");
        assert!(fired[0].sound && fired[0].level == Level::Warn);
        assert!(
            engine.evaluate(&hot, 2_000).is_empty(),
            "still matching: no second signal"
        );
        assert_eq!(engine.hits().len(), 1, "but it stays highlighted");
        // It calms down and flares up again within the 60 s cooldown: highlighted, not re-signalled.
        assert!(engine
            .evaluate(&[facts("xyz:NVDA", true, 5.0, 3e6)], 3_000)
            .is_empty());
        assert!(engine.hits().is_empty());
        assert!(engine.evaluate(&hot, 30_000).is_empty());
        assert_eq!(engine.hits().len(), 1);
        // After the cooldown a new episode signals again.
        engine.evaluate(&[], 40_000);
        assert_eq!(engine.evaluate(&hot, 100_000).len(), 1);
    }

    #[test]
    fn modules_load_from_folder_and_switch_off() {
        let dir = std::env::temp_dir().join(format!("kerf-ext-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("weekend.kerf.json"), WEEKEND).unwrap();
        std::fs::write(dir.join("broken.kerf.json"), "{").unwrap();
        std::fs::write(dir.join("ignored.json"), WEEKEND).unwrap();
        let set = ExtensionSet::load(std::slice::from_ref(&dir), &[]);
        assert_eq!(set.modules.len(), 2, "only *.kerf.json files");
        let broken = set.modules.iter().find(|m| m.id == "broken").unwrap();
        assert!(!broken.enabled && broken.error.is_some());
        assert_eq!(set.rules().len(), 1);
        assert_eq!(
            set.presets()["pairs"][0]["module"],
            "Weekend dislocation alert"
        );
        let off = ExtensionSet::load(
            std::slice::from_ref(&dir),
            &["weekend-dislocation-alert".to_string()],
        );
        assert!(off.rules().is_empty() && off.presets()["pairs"].as_array().unwrap().is_empty());
        assert!(
            ExtensionSet::load(&[dir.join("missing")], &[])
                .modules
                .is_empty(),
            "a missing folder is fine"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cooldowns beyond 7 days are refused at load, and the arithmetic must not overflow even for
    /// a rule that skipped that check.
    #[test]
    fn huge_cooldowns_are_refused() {
        let module = |cooldown: u64| {
            format!(
                r#"{{"kerf_extension": 1, "name": "x", "radar_rules": [{{"id": "r", "label": "l", "cooldown_s": {cooldown}, "when": [{{"field": "hip3", "op": "eq", "value": true}}]}}]}}"#
            )
        };
        let error = parse_module(&module(18_446_744_073_709_552), "x").unwrap_err();
        assert!(error.contains("cooldown_s"), "{error}");
        assert!(parse_module(&module(MAX_COOLDOWN_S), "x").is_ok());
        // Even a rule that bypasses the check (built directly) neither panics nor wraps.
        let (_, _, _, mut rules, _) = parse_module(&module(60), "x").unwrap();
        rules[0].cooldown_s = u64::MAX;
        let mut engine = RuleEngine::new(rules.into_iter().map(|r| ("m".to_string(), r)).collect());
        let hot = vec![facts("xyz:NVDA", true, 41.0, 3e6)];
        assert_eq!(engine.evaluate(&hot, 1_000).len(), 1);
        assert!(engine.evaluate(&[], 2_000).is_empty());
        assert!(
            engine.evaluate(&hot, 3_000).is_empty(),
            "the cooldown holds the second episode back"
        );
    }

    /// Random modules (valid by `parse_module`) and random market sequences: no panic, a rule
    /// signals a market again only after its cooldown, and every map stays bounded.
    #[test]
    fn fuzz_rule_engine_cooldowns_and_bounds() {
        let steps: u64 = std::env::var("KERF_FUZZ_STEPS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(50_000);
        let mut seed: u64 = 0x5DEE_CE66_D1CE_4E5B;
        let mut next = move || {
            seed ^= seed >> 12;
            seed ^= seed << 25;
            seed ^= seed >> 27;
            seed.wrapping_mul(0x2545_F491_4F6C_DD1D)
        };
        let coins = ["xyz:NVDA", "xyz:TSLA", "BTC", "ETH", "km:NVDA"];
        let mut fired_at: HashMap<(usize, String), u64> = HashMap::new();
        let mut engine = RuleEngine::default();
        let mut cooldowns: Vec<u64> = Vec::new();
        let mut now: u64 = 0;
        for step in 0..steps {
            if step % 10_000 == 0 {
                let rules: Vec<String> = (0..1 + next() % 4)
                    .map(|i| {
                        let (cooldown, threshold) = (next() % 601, next() % 60);
                        format!(r#"{{"id": "r{i}", "label": "l{i}", "cooldown_s": {cooldown}, "when": [{{"field": "abs_dislocation_bps", "op": "gt", "value": {threshold}}}]}}"#)
                    })
                    .collect();
                let text = format!(
                    r#"{{"kerf_extension": 1, "name": "fuzz", "radar_rules": [{}]}}"#,
                    rules.join(",")
                );
                let (_, _, _, parsed, _) = parse_module(&text, "fuzz").expect("valid module");
                cooldowns = parsed.iter().map(|r| r.cooldown_s * 1000).collect();
                engine = RuleEngine::new(
                    parsed
                        .into_iter()
                        .map(|r| ("fuzz".to_string(), r))
                        .collect(),
                );
                fired_at.clear();
            }
            now += next() % 3_000;
            let mut markets = Vec::new();
            for coin in coins {
                if next() % 3 != 0 {
                    let dislocation = (next() % 120) as f64 - 60.0;
                    markets.push(facts(coin, coin.contains(':'), dislocation, 1e6));
                }
            }
            for hit in engine.evaluate(&markets, now) {
                let index: usize = hit.rule[1..].parse().unwrap();
                let key = (index, hit.coin.clone());
                if let Some(previous) = fired_at.get(&key) {
                    assert!(
                        now - previous >= cooldowns[index],
                        "step {step}: {key:?} again after {} ms",
                        now - previous
                    );
                }
                fired_at.insert(key, now);
            }
            assert!(engine.hits().len() <= MAX_HITS);
            assert!(
                engine.active.len() <= engine.rules.len() * coins.len()
                    && engine.fired.len() <= engine.rules.len() * coins.len()
            );
        }
    }
}

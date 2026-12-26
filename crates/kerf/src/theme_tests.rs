// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `theme.rs`: the validator (what a value may be and what happens to one that is not), the file
//! that is not TOML, the writer and its round trip, the watcher on explicit times, and a fuzz.

use super::*;
use std::time::{Duration, SystemTime};

fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-theme-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn png_bytes() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.extend_from_slice(&[0u8; 24]);
    bytes
}

/// Writes `text` as the theme file and gives it a modification time of its own (`stamp` seconds
/// after the epoch): two writes in one clock tick must still look different to the watcher.
fn put(dir: &Path, text: &str, stamp: u64) {
    let path = path_in(dir);
    std::fs::write(&path, text).unwrap();
    stamp_file(&path, stamp);
}

fn stamp_file(path: &Path, stamp: u64) {
    let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000 + stamp))
        .unwrap();
}

fn parse(text: &str) -> Parsed {
    let dir = scratch("parse");
    let parsed = parse_text(text, &dir).expect("the text is TOML");
    let _ = std::fs::remove_dir_all(dir);
    parsed
}

fn errors(parsed: &Parsed) -> Vec<&Problem> {
    parsed
        .problems
        .iter()
        .filter(|p| p.level == Level::Error)
        .collect()
}

// ------------------------------------------------------------------------------------------
// What a good file reads as
// ------------------------------------------------------------------------------------------

const FULL: &str = r##"
name = "Night Desk"
author = "A. Person"

[colors]
bid = "#A6E3A1"
ask = "#f38ba8"
surface = "#1e1e2e80"
text-dim = "#abc"

[chart]
up = "#a6e3a1"
down = "#f38ba8"

[fonts.numbers]
family = "JetBrains Mono, monospace"
size_px = 12.5
weight = 500

[fonts.labels]
family = ["Segoe UI", "system-ui"]
size_px = 11

[fonts.headings]
weight = 700

[shape]
radius_card_px = 6
radius_control_px = 4.5
gap_px = 3

[borders]
width_px = 1
color = "#313244"
gradient = ["#313244", "#45475A"]

[panels]
opacity = 0.9

[background]
dim = 0.4
blur_px = 8

[effects]
animations = false
price_flash = true
"##;

#[test]
fn a_good_file_is_read_whole_and_colours_are_normalised() {
    let parsed = parse(FULL);
    assert!(parsed.problems.is_empty(), "{:?}", parsed.problems);
    let theme = parsed.theme;
    assert_eq!(theme.name.as_deref(), Some("Night Desk"));
    assert_eq!(theme.author.as_deref(), Some("A. Person"));
    assert_eq!(theme.colors["bid"], "#a6e3a1", "lower-cased");
    assert_eq!(theme.colors["surface"], "#1e1e2e80", "eight digits stay");
    assert_eq!(
        theme.colors["text-dim"], "#aabbcc",
        "three digits become six"
    );
    assert_eq!(theme.chart.len(), 2);
    let numbers = theme.fonts.numbers.as_ref().unwrap();
    assert_eq!(
        numbers.family.as_deref(),
        Some(&["JetBrains Mono".to_string(), "monospace".to_string()][..])
    );
    assert_eq!((numbers.size_px, numbers.weight), (Some(12.5), Some(500)));
    let labels = theme.fonts.labels.as_ref().unwrap();
    assert_eq!(labels.family.as_ref().unwrap().len(), 2);
    assert_eq!(labels.size_px, Some(11.0));
    assert_eq!(theme.fonts.headings.as_ref().unwrap().weight, Some(700));
    assert_eq!(theme.shape.radius_control_px, Some(4.5));
    assert_eq!(
        theme.borders.gradient,
        Some(["#313244".to_string(), "#45475a".to_string()])
    );
    assert_eq!(theme.panels.opacity, Some(0.9));
    assert_eq!(theme.background.dim, Some(0.4));
    assert_eq!(theme.effects.animations, Some(false));
    assert_eq!(theme.effects.price_flash, Some(true));
}

#[test]
fn an_empty_file_and_a_file_of_comments_are_the_default_look() {
    for text in [
        "",
        "\n\n",
        "# only a comment\n",
        "\u{feff}# with a byte order mark\n",
    ] {
        let parsed = parse(text);
        assert_eq!(parsed.theme, Theme::default(), "{text:?}");
        assert!(parsed.problems.is_empty(), "{text:?}");
    }
    assert_eq!(
        serde_json::to_value(Theme::default()).unwrap(),
        json!({}),
        "the default look has no keys on the wire"
    );
}

#[test]
fn the_wire_form_of_a_theme_has_the_contract_keys() {
    let wire = serde_json::to_value(parse(FULL).theme).unwrap();
    assert_eq!(wire["name"], "Night Desk");
    assert_eq!(wire["colors"]["bid"], "#a6e3a1");
    assert_eq!(
        wire["fonts"]["numbers"]["family"],
        json!(["JetBrains Mono", "monospace"])
    );
    assert_eq!(wire["fonts"]["numbers"]["size_px"], 12.5);
    assert_eq!(wire["fonts"]["numbers"]["weight"], 500);
    assert_eq!(wire["fonts"]["headings"], json!({ "weight": 700 }));
    assert_eq!(wire["shape"]["gap_px"], 3.0);
    assert_eq!(wire["borders"]["gradient"], json!(["#313244", "#45475a"]));
    assert_eq!(wire["panels"]["opacity"], 0.9);
    assert_eq!(wire["background"], json!({ "dim": 0.4, "blur_px": 8.0 }));
    assert_eq!(
        wire["effects"],
        json!({ "animations": false, "price_flash": true })
    );
}

// ------------------------------------------------------------------------------------------
// Colours, numbers, fonts, names
// ------------------------------------------------------------------------------------------

#[test]
fn colours_are_three_six_or_eight_hex_digits_and_nothing_else() {
    for (text, normal) in [
        ("#abc", "#aabbcc"),
        ("#ABC", "#aabbcc"),
        ("#A1b2C3", "#a1b2c3"),
        ("#a1b2c3d4", "#a1b2c3d4"),
        ("  #fff  ", "#ffffff"),
    ] {
        assert_eq!(colour(text).as_deref(), Some(normal), "{text:?}");
    }
    for bad in [
        "",
        "#",
        "##",
        "#ab",
        "#abcd",
        "#abcde",
        "#abcdefg",
        "#1234567",
        "#123456789",
        "abc",
        "aabbcc",
        "red",
        "transparent",
        "rgb(1,2,3)",
        "hsl(0 0% 0%)",
        "var(--x)",
        "url(http://x/y)",
        "#ggg",
        "#abc;color:red",
        "#abc}",
        "#a b",
        "#\u{663}\u{663}\u{663}",
        "#abc\u{200b}",
        "\\#abc",
        "#abc/*",
    ] {
        assert_eq!(colour(bad), None, "{bad:?}");
        let parsed = parse(&format!(
            "[colors]\nbid = {}\n",
            serde_json::to_string(bad).unwrap()
        ));
        assert!(parsed.theme.colors.is_empty(), "{bad:?}");
        assert_eq!(errors(&parsed).len(), 1, "{bad:?}");
        assert_eq!(parsed.problems[0].key, "colors.bid");
    }
    // not a string at all
    for value in ["12", "true", "[\"#abc\"]", "{ a = 1 }", "1979-05-27"] {
        let parsed = parse(&format!("[colors]\nbid = {value}\n"));
        assert!(parsed.theme.colors.is_empty(), "{value}");
        assert_eq!(errors(&parsed).len(), 1, "{value}");
    }
}

/// `[section] key = value`: what is kept of it.
fn one(section: &str, key: &str, value: &str) -> (Theme, Vec<Problem>) {
    let parsed = parse(&format!("[{section}]\n{key} = {value}\n"));
    (parsed.theme, parsed.problems)
}

#[test]
fn numbers_are_held_to_their_bounds() {
    // (section, key, accepted, refused)
    let table: [(&str, &str, &[&str], &[&str]); 8] = [
        (
            "fonts.numbers",
            "size_px",
            &["9", "20", "12.5", "9.0"],
            &[
                "8.99", "20.01", "0", "-12", "\"12\"", "nan", "inf", "-inf", "true", "1e9",
            ],
        ),
        (
            "shape",
            "radius_card_px",
            &["0", "16", "7.5"],
            &["-0.01", "16.5", "\"6\"", "nan", "inf", "100"],
        ),
        (
            "shape",
            "radius_control_px",
            &["0", "16"],
            &["-1", "17", "[]"],
        ),
        (
            "shape",
            "gap_px",
            &["0", "16", "2"],
            &["-1", "16.01", "1e300"],
        ),
        (
            "borders",
            "width_px",
            &["0", "3", "0.5"],
            &["-0.1", "3.01", "10", "nan"],
        ),
        (
            "panels",
            "opacity",
            &["0.5", "1", "1.0", "0.75"],
            &["0.49", "1.01", "0", "-1", "2", "nan"],
        ),
        (
            "background",
            "dim",
            &["0", "0.95", "0.4"],
            &["-0.01", "0.96", "1", "nan"],
        ),
        (
            "background",
            "blur_px",
            &["0", "24", "8.5"],
            &["-1", "24.1", "1000", "inf"],
        ),
    ];
    for (section, key, good, bad) in table {
        for value in good {
            let (theme, problems) = one(section, key, value);
            assert!(
                problems.is_empty(),
                "{section}.{key} = {value}: {problems:?}"
            );
            assert_ne!(
                theme,
                Theme::default(),
                "{section}.{key} = {value} was kept"
            );
        }
        for value in bad {
            let (theme, problems) = one(section, key, value);
            assert_eq!(
                theme,
                Theme::default(),
                "{section}.{key} = {value} is left out"
            );
            assert_eq!(problems.len(), 1, "{section}.{key} = {value}");
            assert_eq!(problems[0].level, Level::Error);
            assert_eq!(problems[0].key, format!("{section}.{key}"));
        }
    }
}

#[test]
fn a_number_is_kept_to_two_decimals() {
    let (theme, _) = one("panels", "opacity", "0.123456");
    assert_eq!(theme.panels.opacity, None, "below 0.5");
    let (theme, _) = one("panels", "opacity", "0.876543");
    assert_eq!(theme.panels.opacity, Some(0.88));
}

#[test]
fn a_weight_is_a_hundred_from_300_to_800() {
    for good in ["300", "400", "500", "600", "700", "800", "400.0"] {
        let (theme, problems) = one("fonts.labels", "weight", good);
        assert!(problems.is_empty(), "{good}");
        assert!(theme.fonts.labels.is_some(), "{good}");
    }
    for bad in [
        "0", "100", "200", "250", "350", "450", "400.5", "900", "1000", "-400", "\"400\"", "nan",
        "inf", "true", "65936", "1e300",
    ] {
        let (theme, problems) = one("fonts.labels", "weight", bad);
        assert_eq!(theme.fonts.labels, None, "{bad}");
        assert_eq!(problems.len(), 1, "{bad}");
        assert_eq!(problems[0].key, "fonts.labels.weight");
    }
}

#[test]
fn a_font_family_is_plain_names_and_nothing_a_stylesheet_could_act_on() {
    let family = |value: &str| -> Option<Vec<String>> {
        let parsed = parse(&format!("[fonts.numbers]\nfamily = {value}\n"));
        parsed.theme.fonts.numbers.and_then(|font| font.family)
    };
    let names = |list: &[&str]| Some(list.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(family("\"Inter\""), names(&["Inter"]));
    assert_eq!(
        family("\"JetBrains Mono, monospace\""),
        names(&["JetBrains Mono", "monospace"])
    );
    assert_eq!(
        family("\" Segoe UI ,system-ui , SANS-SERIF \""),
        names(&["Segoe UI", "system-ui", "sans-serif"]),
        "blanks are trimmed and the generic words are lower-case"
    );
    assert_eq!(
        family("[\"Fira Code\", \"monospace\"]"),
        names(&["Fira Code", "monospace"])
    );
    assert_eq!(family("\"Source Sans 3\""), names(&["Source Sans 3"]));
    assert_eq!(
        family("\"IBM Plex Sans-Condensed\""),
        names(&["IBM Plex Sans-Condensed"])
    );
    assert_eq!(
        family("\"a, b, c, d\""),
        names(&["a", "b", "c", "d"]),
        "four is the most"
    );
    for bad in [
        "\"a, b, c, d, e\"",
        "\"\"",
        "\" \"",
        "\",\"",
        "\"a,\"",
        "\",a\"",
        "\"a,,b\"",
        "\"Inter\\\", url(http://x/f.woff)\"",
        "\"url(http://x/f.woff)\"",
        "\"x(y)\"",
        "\"x;y\"",
        "\"x{y}\"",
        "\"x\\\\y\"",
        "\"'x'\"",
        "\"\\\"x\\\"\"",
        "\"x/y\"",
        "\"x:y\"",
        "\"x@y\"",
        "\"x!important\"",
        "\"x\\ny\"",
        "\"x\\u200by\"",
        "\"-x\"",
        "\" ,x\"",
        "\"serif\"",
        "\"cursive\"",
        "\"inherit\"",
        "\"Initial\"",
        "\"UNSET\"",
        "\"default\"",
        "\"ui-monospace\"",
        "[\"a\", 3]",
        "[]",
        "12",
        "true",
        "{ a = 1 }",
    ] {
        assert_eq!(family(bad), None, "{bad}");
        let parsed = parse(&format!("[fonts.numbers]\nfamily = {bad}\n"));
        assert_eq!(errors(&parsed).len(), 1, "{bad}: {:?}", parsed.problems);
        assert_eq!(parsed.problems[0].key, "fonts.numbers.family");
    }
    // one name of 40 characters passes, 41 does not
    assert!(family(&format!("\"{}\"", "a".repeat(40))).is_some());
    assert!(family(&format!("\"{}\"", "a".repeat(41))).is_none());
    // a name in another script is a name
    assert_eq!(
        family("\"\u{601d}\u{6e90}\u{9ed1}\u{4f53}\""),
        names(&["\u{601d}\u{6e90}\u{9ed1}\u{4f53}"])
    );
}

#[test]
fn name_and_author_lose_control_and_format_characters_and_are_cut() {
    let parsed = parse("name = \"Mo\\u200bon\\u202e\\u0007 Light\\u0000\"\nauthor = \"  me  \"\n");
    assert_eq!(parsed.theme.name.as_deref(), Some("Moon Light"));
    assert_eq!(parsed.theme.author.as_deref(), Some("me"));
    let parsed = parse(&format!("name = \"{}\"\n", "n".repeat(80)));
    assert_eq!(parsed.theme.name.as_ref().unwrap().chars().count(), 60);
    assert_eq!(parsed.problems.len(), 1);
    assert_eq!(parsed.problems[0].level, Level::Warning);
    for bad in ["12", "true", "[\"a\"]"] {
        let parsed = parse(&format!("name = {bad}\n"));
        assert_eq!(parsed.theme.name, None, "{bad}");
        assert_eq!(errors(&parsed).len(), 1, "{bad}");
    }
    // text made of nothing but characters that are taken out is no name
    let parsed = parse("name = \"\\u200b\\u200b\"\n");
    assert_eq!(parsed.theme.name, None);
}

#[test]
fn token_names_are_a_to_z_digits_and_hyphens_and_a_section_holds_128() {
    let good = ["bid", "text-dim", "a", "a1", "x-1-y", &"a".repeat(40)];
    for name in good {
        let parsed = parse(&format!("[colors]\n{name} = \"#fff\"\n"));
        assert_eq!(parsed.theme.colors.len(), 1, "{name}");
        assert!(parsed.problems.is_empty(), "{name}");
    }
    for name in [
        "\"Bid\"",
        "\"1a\"",
        "\"-a\"",
        "\"a_b\"",
        "\"a b\"",
        "\"a.b\"",
        "\"\"",
        "\"\u{432}\u{44b}\"",
        "\"a\\u200b\"",
    ] {
        let parsed = parse(&format!("[colors]\n{name} = \"#fff\"\n"));
        assert!(parsed.theme.colors.is_empty(), "{name}");
        assert_eq!(errors(&parsed).len(), 1, "{name}");
    }
    let long = "a".repeat(41);
    let parsed = parse(&format!("[chart]\n{long} = \"#fff\"\n"));
    assert!(parsed.theme.chart.is_empty());
    assert_eq!(errors(&parsed).len(), 1);
    assert!(parsed.problems[0].key.chars().count() <= 2 * CLIP_CHARS);
    // 128 names fit, the 129th and the rest are left out with one problem
    for section in ["colors", "chart"] {
        let mut text = format!("[{section}]\n");
        for i in 0..128 {
            text.push_str(&format!("k{i} = \"#010203\"\n"));
        }
        let parsed = parse(&text);
        let kept = if section == "colors" {
            &parsed.theme.colors
        } else {
            &parsed.theme.chart
        };
        assert_eq!(kept.len(), 128, "{section}");
        assert!(parsed.problems.is_empty(), "{section}");
        text.push_str("k128 = \"#010203\"\nk129 = \"#010203\"\n");
        let parsed = parse(&text);
        let kept = if section == "colors" {
            &parsed.theme.colors
        } else {
            &parsed.theme.chart
        };
        assert_eq!(kept.len(), 128, "{section}: the first 128 stay");
        assert!(!kept.contains_key("k128"));
        assert_eq!(errors(&parsed).len(), 1, "{section}");
        assert_eq!(
            parsed.problems[0].line,
            Some(130),
            "{section}: at the 129th"
        );
    }
}

#[test]
fn a_gradient_is_two_colours() {
    for good in ["[\"#111\", \"#222222\"]", "[ \"#11223344\", \"#abc\" ]"] {
        let (theme, problems) = one("borders", "gradient", good);
        assert!(problems.is_empty(), "{good}");
        assert!(theme.borders.gradient.is_some(), "{good}");
    }
    for bad in [
        "[]",
        "[\"#111\"]",
        "[\"#111\", \"#222\", \"#333\"]",
        "[\"#111\", \"red\"]",
        "[\"#111\", 2]",
        "\"#111\"",
        "\"#111, #222\"",
        "{ a = \"#111\" }",
    ] {
        let (theme, problems) = one("borders", "gradient", bad);
        assert_eq!(theme.borders.gradient, None, "{bad}");
        assert_eq!(problems.len(), 1, "{bad}");
    }
}

#[test]
fn flags_are_true_or_false() {
    for bad in ["1", "0", "\"true\"", "\"yes\"", "[]"] {
        let (theme, problems) = one("effects", "animations", bad);
        assert_eq!(theme.effects.animations, None, "{bad}");
        assert_eq!(problems.len(), 1, "{bad}");
    }
}

#[test]
fn what_is_not_known_is_reported_as_a_warning_and_changes_nothing() {
    let text = r##"
mood = "calm"

[colors]
bid = "#fff"

[glow]
amount = 3

[fonts.numbers]
size_px = 12
slant = "italic"

[fonts.monospace]
size_px = 13

[shape]
radius = 4

[effects]
sparkles = true
"##;
    let parsed = parse(text);
    assert!(errors(&parsed).is_empty(), "{:?}", parsed.problems);
    let keys: Vec<&str> = parsed.problems.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(
        keys,
        [
            "mood",
            "glow",
            "fonts.numbers.slant",
            "fonts.monospace",
            "shape.radius",
            "effects.sparkles"
        ]
    );
    assert!(parsed.problems.iter().all(|p| p.level == Level::Warning));
    // what was known is still applied
    assert_eq!(parsed.theme.colors["bid"], "#ffffff");
    assert_eq!(
        parsed.theme.fonts.numbers.as_ref().unwrap().size_px,
        Some(12.0)
    );
    assert_eq!(parsed.problems[0].line, Some(2));
}

#[test]
fn a_section_of_the_wrong_kind_is_one_problem() {
    for text in [
        "colors = \"red\"\n",
        "colors = 3\n",
        "colors = [\"#fff\"]\n",
        "fonts = true\n",
        "shape = 1\n",
        "borders = \"x\"\n",
        "panels = []\n",
        "background = 2.5\n",
        "effects = \"on\"\n",
        "fonts.numbers = \"mono\"\n",
    ] {
        let parsed = parse(text);
        assert_eq!(parsed.theme, Theme::default(), "{text}");
        assert_eq!(errors(&parsed).len(), 1, "{text}: {:?}", parsed.problems);
    }
}

#[test]
fn a_problem_names_its_line_and_quotes_a_short_clean_value() {
    let text =
        "name = \"x\"\n\n[colors]\nbid = \"#a6e3a1\"\nask = \"salmon\"\n\n[shape]\ngap_px = 99\n";
    let parsed = parse(text);
    assert_eq!(parsed.problems.len(), 2);
    let (colour_problem, gap) = (&parsed.problems[0], &parsed.problems[1]);
    assert_eq!(
        (
            colour_problem.key.as_str(),
            colour_problem.line,
            colour_problem.value.as_str()
        ),
        ("colors.ask", Some(5), "salmon")
    );
    assert_eq!(
        (gap.key.as_str(), gap.line, gap.value.as_str()),
        ("shape.gap_px", Some(8), "99")
    );
    assert!(gap.why.contains("between 0 and 16"), "{}", gap.why);
    // a long value is cut, and what could hide text is taken out of it
    let long = format!(
        "[colors]\nbid = \"{}\\u202e\\n\\u0007x\"\n",
        "z".repeat(200)
    );
    let problem = &parse(&long).problems[0];
    assert!(
        problem.value.chars().count() <= CLIP_CHARS + 1,
        "{}",
        problem.value
    );
    assert!(problem.value.ends_with('\u{2026}'));
    assert!(!problem
        .value
        .chars()
        .any(|c| c.is_control() || is_format_char(c)));
    // CRLF files count their lines the same way
    let parsed = parse("[colors]\r\nbid = \"#fff\"\r\nask = 1\r\n");
    assert_eq!(parsed.problems[0].line, Some(3));
    // and a byte order mark does not shift them
    let parsed = parse("\u{feff}[colors]\nbid = 1\n");
    assert_eq!(parsed.problems[0].line, Some(2));
}

#[test]
fn at_most_forty_problems_are_listed_and_the_rest_are_counted() {
    let mut text = String::from("[colors]\n");
    for i in 0..100 {
        text.push_str(&format!("c{i} = \"nope\"\n"));
    }
    let parsed = parse(&text);
    assert_eq!(parsed.problems.len(), MAX_PROBLEMS + 1);
    assert_eq!(
        parsed.problems.last().unwrap().why,
        "60 more problems are not listed"
    );
}

// ------------------------------------------------------------------------------------------
// A file that is not TOML
// ------------------------------------------------------------------------------------------

#[test]
fn a_file_that_is_not_toml_gives_the_parsers_line_and_words() {
    let dir = scratch("syntax");
    let problem = parse_text("name = \"x\"\n\n[colors\nbid = 1\n", &dir).unwrap_err();
    assert_eq!(problem.level, Level::Error);
    assert_eq!(problem.line, Some(3));
    assert!(
        problem.why.starts_with("not valid TOML: "),
        "{}",
        problem.why
    );
    assert!(problem.key.is_empty() && problem.value.is_empty());
    for text in [
        "= 1",
        "a = ",
        "a = 1\na = 2\n",
        "[colors]\n[colors]\n",
        "a = \"unclosed\n",
        "a = [1, 2\n",
        "a = 0x\n",
        "{{{{",
        "\u{0}",
        "a = 99999999999999999999999999\n",
    ] {
        let problem = parse_text(text, &dir).unwrap_err();
        assert!(!problem.why.is_empty(), "{text:?}");
        assert!(problem.why.chars().count() < 200, "{text:?}");
    }
    // deeply nested input is refused, not followed
    let deep = format!("a = {}1{}\n", "[".repeat(500), "]".repeat(500));
    assert!(parse_text(&deep, &dir).is_err());
    let _ = std::fs::remove_dir_all(dir);
}

// ------------------------------------------------------------------------------------------
// The background image
// ------------------------------------------------------------------------------------------

fn image_parsed(dir: &Path, name: &str) -> Parsed {
    let text = format!(
        "[background]\nimage = {}\ndim = 0.3\n",
        serde_json::to_string(name).unwrap()
    );
    parse_text(&text, dir).unwrap()
}

#[test]
fn an_image_is_a_plain_file_name_of_a_real_image_in_the_config_folder() {
    let dir = scratch("image");
    std::fs::write(dir.join("wall.png"), png_bytes()).unwrap();
    std::fs::write(dir.join("Photo 2.JPG"), [0xff, 0xd8, 0xff, 0xe0, 0, 0]).unwrap();
    let mut webp = b"RIFF\x10\0\0\0WEBPVP8 ".to_vec();
    webp.extend_from_slice(&[0; 8]);
    std::fs::write(dir.join("w-1_a.b.webp"), webp).unwrap();
    for name in ["wall.png", "Photo 2.JPG", "w-1_a.b.webp"] {
        let parsed = image_parsed(&dir, name);
        assert!(parsed.problems.is_empty(), "{name}: {:?}", parsed.problems);
        assert_eq!(parsed.theme.background.image.as_deref(), Some(name));
        assert_eq!(
            parsed.theme.background.dim,
            Some(0.3),
            "the rest of the section stays"
        );
        assert_eq!(parsed.image_named.as_deref(), Some(name));
    }
    let (_, kind) = locate_image(&dir, "Photo 2.JPG").unwrap();
    assert_eq!(kind.content_type(), "image/jpeg");

    let long = format!("{}.png", "a".repeat(98));
    let bad_names = [
        "../wall.png",
        "..\\wall.png",
        "..",
        "a..b.png",
        "/wall.png",
        "\\wall.png",
        "/etc/passwd",
        "C:\\wall.png",
        "C:wall.png",
        "c:/wall.png",
        "\\\\server\\share\\wall.png",
        "//server/share/wall.png",
        "\\\\?\\C:\\wall.png",
        "http://evil.example/wall.png",
        "https://evil.example/wall.png",
        "file:///C:/wall.png",
        "data:image/png;base64,AAAA",
        "javascript:alert(1).png",
        "sub/wall.png",
        "./wall.png",
        ".wall.png",
        "wall.png.",
        "wall.png:stream",
        "wall.gif",
        "wall.svg",
        "wall.html",
        "wall.png.exe",
        "wall",
        "png",
        ".png",
        "",
        " ",
        "nul.png",
        "NUL.png",
        "con.jpg",
        "COM1.webp",
        "lpt9.png",
        "aux.png",
        "wall.png\u{0}.html",
        "wall\u{202e}gnp.exe",
        "wall%2e%2e.png",
        "wall;x.png",
        "wall'x.png",
        "wall(x).png",
        "url(x).png",
        &long,
    ];
    for name in bad_names {
        let parsed = image_parsed(&dir, name);
        assert_eq!(parsed.theme.background.image, None, "{name:?} is refused");
        assert_eq!(errors(&parsed).len(), 1, "{name:?}: {:?}", parsed.problems);
        assert_eq!(parsed.problems[0].key, "background.image");
        assert!(
            load_background(&dir, name).is_err(),
            "{name:?} is not served either"
        );
    }
    // not text at all
    for value in ["12", "true", "[\"wall.png\"]"] {
        let parsed = parse_text(&format!("[background]\nimage = {value}\n"), &dir).unwrap();
        assert_eq!(parsed.theme.background.image, None, "{value}");
        assert_eq!(errors(&parsed).len(), 1, "{value}");
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_image_that_is_missing_empty_too_big_or_not_what_it_says_is_left_out() {
    let dir = scratch("image-bad");
    let say = |name: &str| image_parsed(&dir, name);
    // no such file
    let parsed = say("nothing.png");
    assert_eq!(parsed.theme.background.image, None);
    assert!(
        parsed.problems[0].why.contains("no such file"),
        "{:?}",
        parsed.problems
    );
    assert_eq!(
        parsed.image_named.as_deref(),
        Some("nothing.png"),
        "the watcher still looks for it, so it shows when it appears"
    );
    // a folder called like an image
    std::fs::create_dir(dir.join("folder.png")).unwrap();
    assert_eq!(say("folder.png").theme.background.image, None);
    // empty
    std::fs::write(dir.join("empty.png"), b"").unwrap();
    assert_eq!(say("empty.png").theme.background.image, None);
    // text in a .png, a png in a .jpg, a jpg in a .webp
    std::fs::write(dir.join("page.png"), "<html><script>alert(1)</script>").unwrap();
    std::fs::write(dir.join("wrong.jpg"), png_bytes()).unwrap();
    std::fs::write(
        dir.join("wrong.webp"),
        [0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    )
    .unwrap();
    for name in ["page.png", "wrong.jpg", "wrong.webp"] {
        let parsed = say(name);
        assert_eq!(parsed.theme.background.image, None, "{name}");
        assert!(
            parsed.problems[0].why.contains("not the kind"),
            "{name}: {:?}",
            parsed.problems
        );
    }
    // 8 MiB is the most
    let big = dir.join("big.png");
    let mut bytes = png_bytes();
    std::fs::write(&big, &bytes).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&big)
        .unwrap()
        .set_len(MAX_IMAGE_BYTES)
        .unwrap();
    assert_eq!(
        say("big.png").theme.background.image.as_deref(),
        Some("big.png")
    );
    bytes.clear();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&big)
        .unwrap()
        .set_len(MAX_IMAGE_BYTES + 1)
        .unwrap();
    let parsed = say("big.png");
    assert_eq!(parsed.theme.background.image, None);
    assert!(
        parsed.problems[0].why.contains("8 MiB"),
        "{:?}",
        parsed.problems
    );
    assert!(load_background(&dir, "big.png").is_err());
    let _ = std::fs::remove_dir_all(dir);
}

/// A link inside the folder that points out of it is not followed. Where the platform lets a test
/// make a link; on Windows that needs a privilege, and the test says it was skipped.
#[test]
fn a_link_out_of_the_config_folder_is_not_followed() {
    let dir = scratch("link-in");
    let outside = scratch("link-out");
    std::fs::write(outside.join("secret.png"), png_bytes()).unwrap();
    std::fs::create_dir(outside.join("pics")).unwrap();
    let link = dir.join("link.png");
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(outside.join("secret.png"), &link);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_file(outside.join("secret.png"), &link);
    #[cfg(not(any(unix, windows)))]
    let made: std::io::Result<()> = Err(std::io::Error::other("no links here"));
    if let Err(error) = made {
        eprintln!("skipped: this machine does not let a test make a file link ({error})");
        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(outside);
        return;
    }
    let parsed = image_parsed(&dir, "link.png");
    assert_eq!(parsed.theme.background.image, None, "{:?}", parsed.problems);
    assert!(
        parsed.problems[0].why.contains("config folder itself"),
        "{:?}",
        parsed.problems
    );
    assert!(load_background(&dir, "link.png").is_err());
    // a link to another file of the folder itself is the folder's own
    std::fs::write(dir.join("real.png"), png_bytes()).unwrap();
    let inner = dir.join("inner.png");
    #[cfg(unix)]
    let _ = std::os::unix::fs::symlink(dir.join("real.png"), &inner);
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_file(dir.join("real.png"), &inner);
    if inner.exists() {
        assert!(image_parsed(&dir, "inner.png").problems.is_empty());
    }
    let _ = std::fs::remove_dir_all(dir);
    let _ = std::fs::remove_dir_all(outside);
}

// ------------------------------------------------------------------------------------------
// A posted theme: the same validator
// ------------------------------------------------------------------------------------------

#[test]
fn a_posted_theme_goes_through_the_same_validator() {
    let dir = scratch("json");
    let posted = json!({
        "name": "Posted",
        "colors": { "bid": "#ABC", "ask": "red", "Bad Name": "#fff" },
        "fonts": { "numbers": { "family": ["Inter", "monospace"], "size_px": 12, "weight": 500 },
                   "labels": { "family": "url(x)" } },
        "shape": { "gap_px": 40 },
        "background": { "image": "../x.png" },
        "effects": { "animations": "yes" },
        "extra": 1,
    });
    let parsed = parse_json(&posted, &dir).unwrap();
    assert_eq!(parsed.theme.colors.len(), 1);
    assert_eq!(parsed.theme.colors["bid"], "#aabbcc");
    assert_eq!(
        parsed.theme.fonts.numbers.as_ref().unwrap().weight,
        Some(500)
    );
    assert_eq!(parsed.theme.fonts.labels, None);
    assert_eq!(parsed.theme.shape, Shape::default());
    assert_eq!(parsed.theme.background, Background::default());
    assert_eq!(parsed.theme.effects, Effects::default());
    let keys: Vec<&str> = parsed.problems.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(
        keys,
        [
            "background.image",
            "colors.Bad Name",
            "colors.ask",
            "effects.animations",
            "extra",
            "fonts.labels.family",
            "shape.gap_px"
        ]
    );
    assert!(
        parsed.problems.iter().all(|p| p.line.is_none()),
        "a posted theme has no lines"
    );
    // not an object, null values, nesting
    for value in [json!([]), json!("x"), json!(1), json!(null)] {
        assert!(parse_json(&value, &dir).is_err(), "{value}");
    }
    let nulls = parse_json(
        &json!({ "colors": null, "shape": { "gap_px": null } }),
        &dir,
    )
    .unwrap();
    assert_eq!(nulls.theme, Theme::default());
    assert_eq!(nulls.problems.len(), 2);
    let mut deep = json!(1);
    for _ in 0..50 {
        deep = json!({ "x": deep });
    }
    assert_eq!(parse_json(&deep, &dir).unwrap().theme, Theme::default());
    let _ = std::fs::remove_dir_all(dir);
}

// ------------------------------------------------------------------------------------------
// Writing and reading back
// ------------------------------------------------------------------------------------------

fn sample_theme(dir: &Path) -> Theme {
    std::fs::write(dir.join("wall.png"), png_bytes()).unwrap();
    let mut text = FULL.to_string();
    text = text.replace("[background]\n", "[background]\nimage = \"wall.png\"\n");
    text = text.replace(
        "name = \"Night Desk\"",
        "name = \"Night \\\"Desk\\\" \\\\ 2\"",
    );
    let parsed = parse_text(&text, dir).unwrap();
    assert!(parsed.problems.is_empty(), "{:?}", parsed.problems);
    parsed.theme
}

#[test]
fn a_theme_written_as_a_file_reads_back_the_same_and_the_text_is_stable() {
    let dir = scratch("roundtrip");
    let theme = sample_theme(&dir);
    let text = to_toml(&theme);
    let again = parse_text(&text, &dir).unwrap();
    assert!(again.problems.is_empty(), "{:?}\n{text}", again.problems);
    assert_eq!(again.theme, theme, "{text}");
    assert_eq!(to_toml(&again.theme), text, "the layout is stable");
    // readable: sections in a fixed order, each with a comment above it
    let order: Vec<&str> = text.lines().filter(|l| l.starts_with('[')).collect();
    assert_eq!(
        order,
        [
            "[colors]",
            "[chart]",
            "[fonts.numbers]",
            "[fonts.labels]",
            "[fonts.headings]",
            "[shape]",
            "[borders]",
            "[panels]",
            "[background]",
            "[effects]"
        ]
    );
    assert!(text.starts_with("# KERF theme."), "{text}");
    assert!(
        text.contains("\n# Interface colours, by token name.\n[colors]\n"),
        "{text}"
    );
    assert!(
        text.contains("name = \"Night \\\"Desk\\\" \\\\ 2\""),
        "{text}"
    );
    // the wire form (what the page posts) is the same theme
    let wire = serde_json::to_value(&theme).unwrap();
    let posted = parse_json(&wire, &dir).unwrap();
    assert!(posted.problems.is_empty(), "{:?}", posted.problems);
    assert_eq!(posted.theme, theme);
    // an empty theme writes only the header and reads back empty
    let empty = to_toml(&Theme::default());
    assert!(!empty.contains('['), "{empty}");
    assert_eq!(parse_text(&empty, &dir).unwrap().theme, Theme::default());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn save_writes_the_file_keeps_the_old_one_once_and_refuses_what_does_not_validate() {
    let dir = scratch("save");
    let first = json!({ "name": "One", "colors": { "bid": "#111111" } });
    let saved = save(&dir, &first).unwrap();
    assert!(!saved.backed_up && saved.warnings.is_empty());
    let on_disk = std::fs::read_to_string(path_in(&dir)).unwrap();
    assert!(
        on_disk.contains("name = \"One\"") && on_disk.contains("bid = \"#111111\""),
        "{on_disk}"
    );
    assert!(!backup_in(&dir).exists());
    // a second, different save keeps the first as the backup
    let second = json!({ "name": "Two", "colors": { "bid": "#222222" } });
    assert!(save(&dir, &second).unwrap().backed_up);
    assert_eq!(std::fs::read_to_string(backup_in(&dir)).unwrap(), on_disk);
    let two = std::fs::read_to_string(path_in(&dir)).unwrap();
    // the same theme again changes nothing, the backup stays the person's earlier file
    assert!(!save(&dir, &second).unwrap().backed_up);
    assert_eq!(std::fs::read_to_string(backup_in(&dir)).unwrap(), on_disk);
    assert_eq!(std::fs::read_to_string(path_in(&dir)).unwrap(), two);
    // a theme with a value that fails writes nothing
    let bad = json!({ "name": "Bad", "colors": { "bid": "nope" } });
    match save(&dir, &bad) {
        Err(SaveError::Invalid(problems)) => assert_eq!(problems[0].key, "colors.bid"),
        other => panic!("{other:?}"),
    }
    assert_eq!(std::fs::read_to_string(path_in(&dir)).unwrap(), two);
    assert!(matches!(
        save(&dir, &json!([1])),
        Err(SaveError::Invalid(_))
    ));
    // an unknown key is dropped with a warning and does not stop the save
    let saved = save(&dir, &json!({ "mood": 1, "colors": { "bid": "#333" } })).unwrap();
    assert_eq!(saved.warnings.len(), 1);
    assert!(!std::fs::read_to_string(path_in(&dir))
        .unwrap()
        .contains("mood"));
    // no leftover temporary files
    let leftovers: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
    // reset: the file becomes the backup, never destroyed
    let current = std::fs::read_to_string(path_in(&dir)).unwrap();
    assert!(reset(&dir).unwrap());
    assert!(!path_in(&dir).exists());
    assert_eq!(std::fs::read_to_string(backup_in(&dir)).unwrap(), current);
    assert!(
        !reset(&dir).unwrap(),
        "nothing to set aside the second time"
    );
    let _ = std::fs::remove_dir_all(dir);
}

// ------------------------------------------------------------------------------------------
// The watcher, on explicit times
// ------------------------------------------------------------------------------------------

fn kind(message: &Option<Value>) -> String {
    message
        .as_ref()
        .map(|m| format!("{}/{}", m["t"], m["source"]))
        .unwrap_or_else(|| "none".into())
}

#[test]
fn the_first_look_tells_the_page_what_is_shown_even_when_there_is_no_file() {
    let dir = scratch("w-first");
    let mut watcher = Watcher::new(dir.clone());
    let message = watcher.poll(0).expect("the first look is always announced");
    assert_eq!(message["t"], "theme");
    assert_eq!(message["source"], "default");
    assert_eq!(message["theme"], json!({}));
    assert_eq!(message["problems"], json!([]));
    assert_eq!(message["file"], path_in(&dir).display().to_string());
    assert!(message["rev"].as_u64().unwrap() > 0);
    // nothing has changed one second later, nor ten
    assert_eq!(kind(&watcher.poll(1_000)), "none");
    assert_eq!(kind(&watcher.poll(11_000)), "none");
    // and a page that comes later gets the same from the view
    assert_eq!(watcher.message(), message);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_look_is_taken_about_once_a_second_and_a_lost_one_is_given_up() {
    let dir = scratch("w-clock");
    let mut watcher = Watcher::new(dir.clone());
    let job = watcher.begin(10_000).expect("the first is due at once");
    assert!(watcher.begin(10_001).is_none(), "one is out");
    assert!(watcher.begin(19_999).is_none(), "still out");
    assert!(
        watcher.begin(20_000).is_some(),
        "its thread is taken for dead after ten seconds"
    );
    // the answer of the first look is no longer wanted when a second was handed out? both are
    // the same generation, so the first one's answer is still taken
    assert!(watcher.apply(job.run(false), 20_001).is_some());
    assert!(watcher.begin(20_500).is_none(), "not a second yet");
    let next = watcher.begin(21_000).expect("a second later");
    assert!(
        watcher.apply(next.run(false), 21_000).is_none(),
        "and nothing changed"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_saved_file_is_announced_once_and_an_unchanged_one_never() {
    let dir = scratch("w-save");
    let mut watcher = Watcher::new(dir.clone());
    assert_eq!(kind(&watcher.poll(0)), "\"theme\"/\"default\"");
    put(&dir, "name = \"One\"\n[colors]\nbid = \"#111\"\n", 1);
    let message = watcher.poll(1_000).expect("the file is new");
    assert_eq!(message["source"], "file");
    assert_eq!(message["theme"]["name"], "One");
    assert_eq!(message["theme"]["colors"]["bid"], "#111111");
    assert_eq!(message["problems"], json!([]));
    let rev = message["rev"].as_u64().unwrap();
    for t in [2_000, 3_000, 4_000] {
        assert_eq!(kind(&watcher.poll(t)), "none", "t={t}");
    }
    // saved again with the same content (a touch): read, same result, no message
    stamp_file(&path_in(&dir), 2);
    assert_eq!(kind(&watcher.poll(5_000)), "none");
    // a real change
    put(&dir, "name = \"Two\"\n[colors]\nbid = \"#222\"\n", 3);
    let message = watcher.poll(6_000).expect("changed");
    assert_eq!(message["theme"]["name"], "Two");
    assert!(
        message["rev"].as_u64().unwrap() > rev,
        "the cache key moves with the message"
    );
    // a change that only touches a comment or the order is the same theme: no message
    put(
        &dir,
        "# edited\nname = \"Two\"\n\n[colors]\nbid = \"#222222\"\n",
        4,
    );
    assert_eq!(kind(&watcher.poll(7_000)), "none");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_file_that_is_not_toml_keeps_the_last_good_theme_and_says_where() {
    let dir = scratch("w-bad");
    let mut watcher = Watcher::new(dir.clone());
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    watcher.poll(0).unwrap();
    // broken: the first look waits for the second, then reports
    put(&dir, "[colors]\nbid = \"#111\"\n[shape\ngap_px = 3\n", 2);
    assert_eq!(
        kind(&watcher.poll(1_000)),
        "none",
        "a second look is asked for first"
    );
    assert_eq!(kind(&watcher.poll(1_100)), "none", "too early for it");
    let message = watcher
        .poll(1_150)
        .expect("still broken after 150 ms: reported");
    assert_eq!(message["source"], "file");
    assert_eq!(
        message["theme"]["colors"]["bid"], "#111111",
        "the last good theme stays"
    );
    assert_eq!(message["problems"].as_array().unwrap().len(), 1);
    assert_eq!(message["problems"][0]["level"], "error");
    assert_eq!(message["problems"][0]["line"], 3);
    assert!(message["problems"][0]["why"]
        .as_str()
        .unwrap()
        .starts_with("not valid TOML"));
    // it is said once
    assert_eq!(kind(&watcher.poll(2_150)), "none");
    assert_eq!(kind(&watcher.poll(9_000)), "none");
    // fixed: the new theme and no problems
    put(&dir, "[colors]\nbid = \"#333\"\n", 3);
    let message = watcher.poll(10_000).expect("fixed");
    assert_eq!(message["theme"]["colors"]["bid"], "#333333");
    assert_eq!(message["problems"], json!([]));
    // a value that fails is not a broken file: the rest applies at once, the problem is listed
    put(&dir, "[colors]\nbid = \"#444\"\nask = \"red\"\n", 4);
    let message = watcher.poll(11_000).expect("changed");
    assert_eq!(message["theme"]["colors"], json!({ "bid": "#444444" }));
    assert_eq!(message["problems"][0]["key"], "colors.ask");
    assert_eq!(message["problems"][0]["line"], 3);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_broken_file_at_the_start_shows_the_default_look_and_the_problem() {
    let dir = scratch("w-bad-first");
    put(&dir, "this is not toml\n", 1);
    let mut watcher = Watcher::new(dir.clone());
    assert_eq!(kind(&watcher.poll(0)), "none");
    let message = watcher.poll(150).expect("reported at the second look");
    assert_eq!(message["theme"], json!({}));
    assert_eq!(message["source"], "file");
    assert_eq!(message["problems"][0]["level"], "error");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_file_taken_away_is_the_default_look_again() {
    let dir = scratch("w-delete");
    let mut watcher = Watcher::new(dir.clone());
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    watcher.poll(0).unwrap();
    std::fs::remove_file(path_in(&dir)).unwrap();
    let message = watcher.poll(1_000).expect("gone");
    assert_eq!(message["source"], "default");
    assert_eq!(message["theme"], json!({}));
    assert_eq!(message["problems"], json!([]));
    assert_eq!(kind(&watcher.poll(2_000)), "none");
    // and it comes back
    put(&dir, "[colors]\nbid = \"#222\"\n", 2);
    let message = watcher.poll(3_000).expect("back");
    assert_eq!(message["source"], "file");
    // taken away while the page showed a theme with a problem: the problem goes too
    put(&dir, "[colors]\nbid = \"nope\"\n", 3);
    assert!(
        watcher.poll(4_000).unwrap()["problems"]
            .as_array()
            .unwrap()
            .len()
            == 1
    );
    std::fs::remove_file(path_in(&dir)).unwrap();
    assert_eq!(watcher.poll(5_000).unwrap()["problems"], json!([]));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_editor_that_saves_in_two_steps_does_not_flash_a_broken_state() {
    let dir = scratch("w-two-step");
    let mut watcher = Watcher::new(dir.clone());
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    watcher.poll(0).unwrap();
    // step one: truncated to nothing
    std::fs::File::create(path_in(&dir)).unwrap();
    stamp_file(&path_in(&dir), 2);
    assert_eq!(
        kind(&watcher.poll(1_000)),
        "none",
        "an empty file is not reported at once"
    );
    // step two lands within the retry time
    put(&dir, "[colors]\nbid = \"#222\"\nask = \"#333\"\n", 3);
    let message = watcher.poll(1_150).expect("the finished file");
    assert_eq!(
        message["theme"]["colors"],
        json!({ "bid": "#222222", "ask": "#333333" })
    );
    assert_eq!(message["problems"], json!([]));
    assert_eq!(message["source"], "file");
    // step one as half a file (cut in the middle of a value)
    put(&dir, "[colors]\nbid = \"#222\"\nask = \"#33", 4);
    assert_eq!(kind(&watcher.poll(2_150)), "none");
    put(&dir, "[colors]\nbid = \"#222\"\nask = \"#333444\"\n", 5);
    let message = watcher.poll(2_300).expect("the finished file");
    assert_eq!(message["problems"], json!([]));
    assert_eq!(message["theme"]["colors"]["ask"], "#333444");
    // a file that stays empty is an empty theme: the default look, from the file
    std::fs::File::create(path_in(&dir)).unwrap();
    stamp_file(&path_in(&dir), 6);
    assert_eq!(kind(&watcher.poll(3_300)), "none");
    let message = watcher.poll(3_450).expect("still empty");
    assert_eq!(message["theme"], json!({}));
    assert_eq!(message["source"], "file");
    assert_eq!(message["problems"], json!([]));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_file_that_cannot_be_read_as_text_or_is_too_big_is_a_bad_file_not_a_panic() {
    let dir = scratch("w-bytes");
    let mut watcher = Watcher::new(dir.clone());
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    watcher.poll(0).unwrap();
    std::fs::write(path_in(&dir), [0x66, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]).unwrap();
    stamp_file(&path_in(&dir), 2);
    assert_eq!(kind(&watcher.poll(1_000)), "none");
    let message = watcher.poll(1_150).unwrap();
    assert!(message["problems"][0]["why"]
        .as_str()
        .unwrap()
        .contains("UTF-8"));
    assert_eq!(message["theme"]["colors"]["bid"], "#111111");
    // over 64 KiB: not read
    let big = format!(
        "# {}\n[colors]\nbid = \"#999\"\n",
        "x".repeat(MAX_FILE_BYTES as usize)
    );
    put(&dir, &big, 3);
    assert_eq!(
        kind(&watcher.poll(2_150)),
        "none",
        "looked at once more first"
    );
    let message = watcher.poll(2_300).unwrap();
    assert!(
        message["problems"][0]["why"]
            .as_str()
            .unwrap()
            .contains("64 KiB"),
        "{message}"
    );
    assert_eq!(
        message["theme"]["colors"]["bid"], "#111111",
        "the last good theme stays"
    );
    // exactly 64 KiB is read
    let mut exact = String::from("[colors]\nbid = \"#555\"\n# ");
    exact.push_str(&"y".repeat(MAX_FILE_BYTES as usize - exact.len() - 1));
    exact.push('\n');
    assert_eq!(exact.len() as u64, MAX_FILE_BYTES);
    put(&dir, &exact, 4);
    assert_eq!(
        watcher.poll(3_400).unwrap()["theme"]["colors"]["bid"],
        "#555555"
    );
    // a folder in the file's place
    std::fs::remove_file(path_in(&dir)).unwrap();
    std::fs::create_dir(path_in(&dir)).unwrap();
    assert_eq!(kind(&watcher.poll(4_400)), "none");
    let message = watcher.poll(4_550).unwrap();
    assert!(message["problems"][0]["why"]
        .as_str()
        .unwrap()
        .contains("not a file"));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_image_that_appears_or_changes_after_the_file_was_saved_is_noticed() {
    let dir = scratch("w-image");
    let mut watcher = Watcher::new(dir.clone());
    put(&dir, "[background]\nimage = \"wall.png\"\ndim = 0.5\n", 1);
    let message = watcher.poll(0).unwrap();
    assert_eq!(message["theme"]["background"], json!({ "dim": 0.5 }));
    assert_eq!(message["problems"][0]["key"], "background.image");
    // the image is put there afterwards: no edit of the theme file
    std::fs::write(dir.join("wall.png"), png_bytes()).unwrap();
    let message = watcher.poll(1_000).expect("the image is there now");
    assert_eq!(
        message["theme"]["background"],
        json!({ "image": "wall.png", "dim": 0.5 })
    );
    assert_eq!(message["problems"], json!([]));
    let rev = message["rev"].as_u64().unwrap();
    assert_eq!(kind(&watcher.poll(2_000)), "none");
    // it is replaced by a file that is no image: left out again, said again
    std::fs::write(
        dir.join("wall.png"),
        "not an image at all, longer than before",
    )
    .unwrap();
    let message = watcher.poll(3_000).expect("the image went bad");
    assert_eq!(message["theme"]["background"], json!({ "dim": 0.5 }));
    assert!(message["rev"].as_u64().unwrap() > rev);
    // and removed: the problem is another one now
    std::fs::remove_file(dir.join("wall.png")).unwrap();
    let message = watcher.poll(4_000).expect("the problem changed");
    assert!(message["problems"][0]["why"]
        .as_str()
        .unwrap()
        .contains("no such file"));
    assert_eq!(
        kind(&watcher.poll(5_000)),
        "none",
        "the same problem, nothing new to say"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_look_taken_before_the_desk_wrote_the_file_itself_is_dropped() {
    let dir = scratch("w-stale");
    let mut watcher = Watcher::new(dir.clone());
    let old = watcher.begin(0).unwrap();
    let old_probe = old.run(false);
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    let message = watcher.look_now(10).expect("the file as it is now");
    assert_eq!(message["theme"]["colors"]["bid"], "#111111");
    assert_eq!(
        kind(&watcher.apply(old_probe, 20)),
        "none",
        "the old look says there was no file"
    );
    assert_eq!(watcher.message()["theme"]["colors"]["bid"], "#111111");
    // the clock restarts after a forced look
    assert!(watcher.begin(500).is_none());
    assert!(watcher.begin(1_010).is_some());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_desk_that_comes_to_the_front_says_what_it_shows_again() {
    let dir = scratch("w-wake");
    let mut watcher = Watcher::new(dir.clone());
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    watcher.poll(0).unwrap();
    assert_eq!(kind(&watcher.poll(1_000)), "none");
    watcher.wake();
    let message = watcher
        .poll(1_001)
        .expect("woken: announced even though nothing changed");
    assert_eq!(message["theme"]["colors"]["bid"], "#111111");
    assert_eq!(kind(&watcher.poll(2_001)), "none");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn what_a_page_saves_comes_back_identical_through_the_file_and_the_watcher() {
    let dir = scratch("w-roundtrip");
    let posted = serde_json::to_value(sample_theme(&dir)).unwrap();
    save(&dir, &posted).unwrap();
    let mut watcher = Watcher::new(dir.clone());
    let message = watcher.poll(0).unwrap();
    assert_eq!(message["theme"], posted);
    assert_eq!(message["problems"], json!([]));
    assert_eq!(message["source"], "file");
    let _ = std::fs::remove_dir_all(dir);
}

// ------------------------------------------------------------------------------------------
// The starter palettes (examples/themes/*.toml, written by ui/scripts/derive-palettes.mjs)
// ------------------------------------------------------------------------------------------

/// Every example theme is a file the real validator accepts without a single problem, says who made it, has its colours and its
/// chart colours, and writes back to the same theme (so a palette chosen in Setup and the file a person copies are one thing).
#[test]
fn the_example_themes_are_valid_files() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/themes");
    let mut seen = Vec::new();
    for entry in std::fs::read_dir(&folder).expect("examples/themes is there") {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("toml") {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let parsed = parse(&text);
        assert!(
            parsed.problems.is_empty(),
            "{name}: the validator has something to say: {:?}",
            parsed.problems
        );
        let theme = &parsed.theme;
        assert!(
            theme.name.is_some() && theme.author.is_some(),
            "{name}: a name and an author"
        );
        assert!(
            theme.colors.len() >= 40,
            "{name}: its interface colours ({})",
            theme.colors.len()
        );
        assert!(
            theme.chart.len() >= 30,
            "{name}: its chart colours ({})",
            theme.chart.len()
        );
        assert!(
            theme.colors.len() + theme.chart.len() >= 90,
            "{name}: a complete theme"
        );
        // the file is smaller than the largest file the desk reads
        assert!(
            (text.len() as u64) < MAX_FILE_BYTES / 4,
            "{name}: {} bytes",
            text.len()
        );
        let again = parse(&to_toml(theme));
        assert_eq!(again.theme, *theme, "{name}: written and read back");
        seen.push(name);
    }
    assert_eq!(
        seen.len(),
        8,
        "the eight palettes (six MIT, KERF Light, KERF Night): {seen:?}"
    );
}

// ------------------------------------------------------------------------------------------
// Fuzz
// ------------------------------------------------------------------------------------------

/// xorshift: the same cases on every run.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn pick<'a>(&mut self, list: &'a [&'a str]) -> &'a str {
        list[self.below(list.len())]
    }
}

fn within(value: Option<f64>, (low, high): (f64, f64)) -> bool {
    value.is_none_or(|v| v.is_finite() && v >= low && v <= high && (v * 100.0).round() / 100.0 == v)
}

fn safe_colour(text: &str) -> bool {
    let digits = text.strip_prefix('#').unwrap_or("");
    (digits.len() == 6 || digits.len() == 8)
        && digits
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn safe_font(font: &Option<Font>) -> bool {
    let Some(font) = font else { return true };
    within(font.size_px, SIZE_PX)
        && font.weight.is_none_or(|w| WEIGHTS.contains(&w))
        && font.family.as_ref().is_none_or(|names| {
            (1..=MAX_FAMILY_NAMES).contains(&names.len())
                && names.iter().all(|name| {
                    name.chars().count() <= MAX_FONT_NAME_CHARS
                        && !name.is_empty()
                        && name
                            .chars()
                            .all(|c| c.is_alphanumeric() || c == ' ' || c == '-')
                })
        })
}

/// Whatever the file was, nothing outside the bounds got into the theme.
fn assert_safe(theme: &Theme, dir: &Path) {
    for map in [&theme.colors, &theme.chart] {
        assert!(map.len() <= MAX_NAMES);
        for (name, value) in map {
            assert!(valid_name(name), "{name:?}");
            assert!(safe_colour(value), "{value:?}");
        }
    }
    for label in [&theme.name, &theme.author].into_iter().flatten() {
        assert!(label.chars().count() <= MAX_LABEL_CHARS);
        assert!(
            !label.chars().any(|c| c.is_control() || is_format_char(c)),
            "{label:?}"
        );
    }
    for font in [
        &theme.fonts.numbers,
        &theme.fonts.labels,
        &theme.fonts.headings,
    ] {
        assert!(safe_font(font), "{font:?}");
    }
    let s = &theme.shape;
    assert!(within(s.radius_card_px, RADIUS_PX) && within(s.radius_control_px, RADIUS_PX));
    assert!(within(s.gap_px, GAP_PX));
    assert!(within(theme.borders.width_px, BORDER_PX));
    assert!(theme.borders.color.as_deref().is_none_or(safe_colour));
    if let Some([a, b]) = &theme.borders.gradient {
        assert!(safe_colour(a) && safe_colour(b));
    }
    assert!(within(theme.panels.opacity, OPACITY));
    assert!(within(theme.background.dim, DIM) && within(theme.background.blur_px, BLUR_PX));
    if let Some(image) = &theme.background.image {
        assert!(locate_image(dir, image).is_ok(), "{image:?}");
    }
}

fn assert_problems_bounded(problems: &[Problem]) {
    assert!(problems.len() <= MAX_PROBLEMS + 1);
    for p in problems {
        assert!(p.value.chars().count() <= CLIP_CHARS + 1, "{:?}", p.value);
        assert!(p.key.chars().count() <= 2 * CLIP_CHARS + 1, "{:?}", p.key);
        for text in [&p.value, &p.key] {
            assert!(
                !text.chars().any(|c| c.is_control() || is_format_char(c)),
                "{text:?}"
            );
        }
    }
}

#[test]
fn random_bytes_as_the_file_never_panic_and_never_give_a_value_outside_the_bounds() {
    let dir = scratch("fuzz-bytes");
    std::fs::write(dir.join("wall.png"), png_bytes()).unwrap();
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut parsed_ok = 0;
    // pure noise
    for _ in 0..4_000 {
        let len = rng.below(400);
        let bytes: Vec<u8> = (0..len).map(|_| rng.next() as u8).collect();
        let text = String::from_utf8_lossy(&bytes).to_string();
        if let Ok(parsed) = parse_text(&text, &dir) {
            parsed_ok += 1;
            assert_safe(&parsed.theme, &dir);
            assert_problems_bounded(&parsed.problems);
        }
    }
    // a good file with bytes changed, cut and repeated: gets past the parser far more often
    const ALPHABET: &[u8] = b"\"'#[]{}=,.-\n\\ 09azAZ";
    let seed = FULL.replace("[background]\n", "[background]\nimage = \"wall.png\"\n");
    let mut survived = 0;
    for _ in 0..4_000 {
        let mut bytes = seed.clone().into_bytes();
        for _ in 0..1 + rng.below(6) {
            if bytes.is_empty() {
                break;
            }
            let at = rng.below(bytes.len());
            match rng.below(4) {
                0 => bytes[at] = rng.next() as u8,
                1 => {
                    bytes.remove(at);
                }
                2 => bytes.insert(at, ALPHABET[rng.below(ALPHABET.len())]),
                _ => bytes.truncate(at.max(1)),
            }
        }
        let text = String::from_utf8_lossy(&bytes).to_string();
        if let Ok(parsed) = parse_text(&text, &dir) {
            survived += 1;
            assert_safe(&parsed.theme, &dir);
            assert_problems_bounded(&parsed.problems);
        }
    }
    assert!(
        survived > 500,
        "the mutations should often still be TOML ({survived})"
    );
    let _ = parsed_ok;
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn random_values_in_every_key_never_give_a_value_outside_the_bounds() {
    let dir = scratch("fuzz-values");
    std::fs::write(dir.join("wall.png"), png_bytes()).unwrap();
    let keys = [
        "name",
        "author",
        "colors.bid",
        "colors.x-y",
        "colors.Bad",
        "chart.up",
        "chart.a_b",
        "fonts.numbers.family",
        "fonts.labels.family",
        "fonts.headings.family",
        "fonts.numbers.size_px",
        "fonts.labels.size_px",
        "fonts.headings.weight",
        "fonts.labels.weight",
        "fonts.other.size_px",
        "shape.radius_card_px",
        "shape.radius_control_px",
        "shape.gap_px",
        "borders.width_px",
        "borders.color",
        "borders.gradient",
        "panels.opacity",
        "background.image",
        "background.dim",
        "background.blur_px",
        "effects.animations",
        "effects.price_flash",
        "zzz",
        "colors",
        "fonts",
        "background",
        "effects.x.y",
    ];
    let numbers = [
        "0",
        "-0",
        "1",
        "-1",
        "7",
        "9",
        "20",
        "12.5",
        "400",
        "0.5",
        "0.95",
        "1.0",
        "16",
        "24",
        "3",
        "1e2",
        "1e-9",
        "1e308",
        "-1e308",
        "9223372036854775807",
        "-9223372036854775808",
        "nan",
        "inf",
        "-inf",
        "+5",
        "0.1",
        "0.333333333",
        "299.99",
        "1_000",
    ];
    let strings = [
        "\"#fff\"",
        "\"#A1B2C3\"",
        "\"#a1b2c3d4\"",
        "\"red\"",
        "\"\"",
        "\"#\"",
        "\"wall.png\"",
        "\"../wall.png\"",
        "\"C:\\\\wall.png\"",
        "\"Inter\"",
        "\"Inter, monospace\"",
        "\"a, b, c, d, e\"",
        "\"url(x)\"",
        "\"x\\u202ey\"",
        "\"\\u0000\"",
        "\"\\uFEFF#fff\"",
        "\"\u{1f600}\"",
        "\"\u{627}\u{644}\"",
        "\"  spaced  \"",
        "\"nul.png\"",
        "'literal'",
        "\"\"\"multi\nline\"\"\"",
        "\"monospace\"",
        "\"serif\"",
        "\"inherit\"",
    ];
    let others = [
        "true",
        "false",
        "[]",
        "[1, 2]",
        "[\"#fff\", \"#000\"]",
        "[\"#fff\"]",
        "[\"a\", \"b\"]",
        "{ a = 1 }",
        "{}",
        "1979-05-27T07:32:00Z",
        "[[1], [2]]",
        "[{ a = 1 }]",
    ];
    let mut rng = Rng(0x2545_f491_4f6c_dd1d);
    let mut kept = 0usize;
    for _ in 0..6_000 {
        let text = random_file(&mut rng, &keys, &numbers, &strings, &others);
        match parse_text(&text, &dir) {
            Ok(parsed) => {
                assert_safe(&parsed.theme, &dir);
                assert_problems_bounded(&parsed.problems);
                if parsed.theme != Theme::default() {
                    kept += 1;
                }
                // what survived writes and reads back the same
                let again = parse_text(&to_toml(&parsed.theme), &dir).unwrap();
                assert_eq!(again.theme, parsed.theme, "{text}");
                assert!(errors(&again).is_empty(), "{text}: {:?}", again.problems);
            }
            Err(problem) => assert!(!problem.why.is_empty()),
        }
    }
    assert!(
        kept > 1_000,
        "enough cases got through to mean something ({kept})"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// A file of random `key = value` lines (dotted keys, so no table header is needed). TOML refuses
/// a key written twice and a key that is a table in one line and a value in another, so those
/// are not drawn.
fn random_file(
    rng: &mut Rng,
    keys: &[&str],
    numbers: &[&str],
    strings: &[&str],
    others: &[&str],
) -> String {
    let mut text = String::new();
    let mut used: Vec<&str> = Vec::new();
    for _ in 0..1 + rng.below(25) {
        let key = rng.pick(keys);
        let clash = used.iter().any(|other| {
            *other == key
                || key.starts_with(&format!("{other}."))
                || other.starts_with(&format!("{key}."))
        });
        if clash {
            continue;
        }
        used.push(key);
        let value = match rng.below(10) {
            0..=4 => rng.pick(numbers),
            5..=8 => rng.pick(strings),
            _ => rng.pick(others),
        };
        text.push_str(&format!("{key} = {value}\n"));
    }
    text
}

// ------------------------------------------------------------------------------------------
// One validation for every way of writing a theme, and one step back
// ------------------------------------------------------------------------------------------

/// What the page's save, an agent's proposal and the file itself are all held to: `validate` is
/// the first half of `save`, and the words of a refusal are `problem_words`.
#[test]
fn validate_is_what_save_refuses_and_takes() {
    let dir = scratch("validate");
    let good = json!({ "name": "A", "colors": { "bid": "#ABC" }, "mood": 1 });
    let parsed = validate(&dir, &good).unwrap();
    assert_eq!(parsed.theme.colors["bid"], "#aabbcc");
    assert_eq!(
        parsed.problems.len(),
        1,
        "the unknown key is a warning, kept for the caller"
    );
    assert_eq!(parsed.problems[0].level, Level::Warning);
    assert!(save(&dir, &good).is_ok(), "a save takes it, as a file does");
    for bad in [
        json!({ "colors": { "bid": "nope" } }),
        json!({ "shape": { "gap_px": 99 }, "mood": 1 }),
        json!(["not", "an", "object"]),
    ] {
        let problems = validate(&dir, &bad).unwrap_err();
        assert_eq!(save(&dir, &bad), Err(SaveError::Invalid(problems.clone())));
        assert!(!problem_words(&problems).is_empty());
    }
    // the first value that failed is the one named, before a warning that came earlier
    let problems = validate(&dir, &json!({ "mood": 1, "colors": { "bid": "nope" } })).unwrap_err();
    assert_eq!(
        problem_words(&problems),
        "colors.bid: a colour is #rgb, #rrggbb or #rrggbbaa in quotes"
    );
    assert_eq!(problem_words(&[]), "the theme is not valid");
}

/// `undo` puts the earlier file back (the file and its backup change places), only while the file
/// is exactly what the proposal wrote; with no earlier file it sets the theme aside like a reset.
#[test]
fn undo_swaps_with_the_backup_and_never_touches_a_theme_that_changed() {
    let dir = scratch("undo");
    save(&dir, &json!({ "name": "Earlier" })).unwrap();
    let earlier = std::fs::read_to_string(path_in(&dir)).unwrap();
    save(&dir, &json!({ "name": "Proposed" })).unwrap();
    let written = std::fs::read_to_string(path_in(&dir)).unwrap();
    assert_eq!(read_text(&dir).as_deref(), Some(written.as_str()));
    // changed by hand since: refused, nothing moves
    std::fs::write(path_in(&dir), "name = \"Hand\"\n").unwrap();
    let err = undo(&dir, &written, true).unwrap_err();
    assert!(err.contains("was changed"), "{err}");
    assert_eq!(
        std::fs::read_to_string(path_in(&dir)).unwrap(),
        "name = \"Hand\"\n"
    );
    assert_eq!(std::fs::read_to_string(backup_in(&dir)).unwrap(), earlier);
    // as it was written: the two change places
    std::fs::write(path_in(&dir), &written).unwrap();
    undo(&dir, &written, true).unwrap();
    assert_eq!(std::fs::read_to_string(path_in(&dir)).unwrap(), earlier);
    assert_eq!(std::fs::read_to_string(backup_in(&dir)).unwrap(), written);
    assert!(!dir.join(format!("{THEME_FILE}.undo")).exists());
    // no earlier file: the proposed one is set aside, as a reset does
    let fresh = scratch("undo-fresh");
    save(&fresh, &json!({ "name": "Only" })).unwrap();
    let only = std::fs::read_to_string(path_in(&fresh)).unwrap();
    undo(&fresh, &only, false).unwrap();
    assert!(!path_in(&fresh).exists());
    assert_eq!(std::fs::read_to_string(backup_in(&fresh)).unwrap(), only);
    // nothing there, nothing to take back; a backup that is gone is said
    assert!(undo(&fresh, &only, false)
        .unwrap_err()
        .contains("not there"));
    let lost = scratch("undo-lost");
    save(&lost, &json!({ "name": "One" })).unwrap();
    let one = std::fs::read_to_string(path_in(&lost)).unwrap();
    assert!(undo(&lost, &one, true).unwrap_err().contains("backup"));
    assert_eq!(std::fs::read_to_string(path_in(&lost)).unwrap(), one);
}

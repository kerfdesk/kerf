// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tokens of KERF Script.

use crate::ScriptError;

#[derive(Debug, Clone, PartialEq)]
pub enum Tok {
    Num(f64),
    Ident(String),
    Str(String),
    /// one of `( ) [ ] , = ? : + - * / % < <= > >= == != ;`
    Punct(&'static str),
    /// the end of a statement: a new line outside brackets, or `;`
    End,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Token {
    pub tok: Tok,
    pub line: u32,
    pub col: u32,
}

const PUNCT: [&str; 20] = [
    "<=", ">=", "==", "!=", "(", ")", "[", "]", ",", "=", "?", ":", "+", "-", "*", "/", "%", "<",
    ">", ";",
];

/// The tokens of `source`. A new line ends a statement unless it is inside brackets or the line
/// ends with an operator that needs more.
pub fn tokens(source: &str) -> Result<Vec<Token>, ScriptError> {
    let mut out: Vec<Token> = Vec::new();
    let chars: Vec<char> = source.chars().collect();
    let (mut i, mut line, mut col) = (0usize, 1u32, 1u32);
    let mut depth = 0i32;
    while i < chars.len() {
        let c = chars[i];
        if c == '\n' {
            let continues = matches!(
                out.last(),
                Some(Token { tok: Tok::Punct(p), .. })
                    if !matches!(*p, ")" | "]" | ";")
            );
            if depth == 0
                && !continues
                && !matches!(out.last(), Some(Token { tok: Tok::End, .. }) | None)
            {
                out.push(Token {
                    tok: Tok::End,
                    line,
                    col,
                });
            }
            i += 1;
            line += 1;
            col = 1;
            continue;
        }
        if c.is_whitespace() {
            i += 1;
            col += 1;
            continue;
        }
        // comments run to the end of the line
        if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        let (tline, tcol) = (line, col);
        if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit()))
        {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            // an exponent: 1e-4
            if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E') {
                let mut j = i + 1;
                if j < chars.len() && (chars[j] == '-' || chars[j] == '+') {
                    j += 1;
                }
                if j < chars.len() && chars[j].is_ascii_digit() {
                    i = j;
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            let text: String = chars[start..i].iter().collect();
            let value = text.parse::<f64>().map_err(|_| ScriptError {
                message: format!("{text:?} is not a number"),
                line: tline,
                col: tcol,
            })?;
            col += (i - start) as u32;
            out.push(Token {
                tok: Tok::Num(value),
                line: tline,
                col: tcol,
            });
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            col += (i - start) as u32;
            out.push(Token {
                tok: Tok::Ident(text),
                line: tline,
                col: tcol,
            });
            continue;
        }
        if c == '"' || c == '\'' {
            let quote = c;
            let start = i + 1;
            i += 1;
            while i < chars.len() && chars[i] != quote && chars[i] != '\n' {
                i += 1;
            }
            if i >= chars.len() || chars[i] != quote {
                return Err(ScriptError {
                    message: "a text is not closed on its line".into(),
                    line: tline,
                    col: tcol,
                });
            }
            let text: String = chars[start..i].iter().collect();
            i += 1;
            col += (i - start + 1) as u32;
            out.push(Token {
                tok: Tok::Str(text),
                line: tline,
                col: tcol,
            });
            continue;
        }
        let two: String = chars[i..(i + 2).min(chars.len())].iter().collect();
        let found = PUNCT
            .iter()
            .find(|p| (p.len() == 2 && two == **p) || (p.len() == 1 && p.starts_with(c)));
        let Some(p) = found else {
            return Err(ScriptError {
                message: format!("{c:?} is not part of KERF Script"),
                line: tline,
                col: tcol,
            });
        };
        match *p {
            "(" | "[" => depth += 1,
            ")" | "]" => depth -= 1,
            _ => {}
        }
        let tok = if *p == ";" { Tok::End } else { Tok::Punct(p) };
        i += p.len();
        col += p.len() as u32;
        out.push(Token {
            tok,
            line: tline,
            col: tcol,
        });
    }
    if !matches!(out.last(), Some(Token { tok: Tok::End, .. }) | None) {
        out.push(Token {
            tok: Tok::End,
            line,
            col,
        });
    }
    Ok(out)
}

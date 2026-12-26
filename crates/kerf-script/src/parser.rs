// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The syntax tree of KERF Script and the parser that builds it (precedence climbing).

use crate::lexer::{Tok, Token};
use crate::{ScriptError, MAX_DEPTH, MAX_STATEMENTS};

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    Num(f64),
    Str(String),
    /// a name and where it is written
    Var(String, (u32, u32)),
    /// `name(args)` and where it is written
    Call(String, Vec<Expr>, (u32, u32)),
    /// `x[n]`: the value n bars back
    Index(Box<Expr>, Box<Expr>),
    Unary(&'static str, Box<Expr>),
    Binary(&'static str, Box<Expr>, Box<Expr>),
    /// `c ? a : b`
    Cond(Box<Expr>, Box<Expr>, Box<Expr>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub expr: Expr,
    pub line: u32,
    pub col: u32,
    /// levels of the tree under this node (a leaf is 1)
    pub depth: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Stmt {
    /// `input name = default`
    Input { name: String, default: f64 },
    /// `let name = expr`
    Let { name: String, value: Node },
    /// a call on its own: `plot_line(...)`, `enter_long(...)`
    Do(Node),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    pub stmt: Stmt,
    pub line: u32,
    pub col: u32,
}

const KEYWORDS: [&str; 7] = ["let", "input", "and", "or", "not", "true", "false"];

/// How deep the parser itself may recurse: a level of nesting passes through `expr` and `unary`.
const MAX_RECURSION: usize = 2 * MAX_DEPTH + 8;

struct Parser<'a> {
    toks: &'a [Token],
    pos: usize,
    recursion: usize,
}

pub fn parse(toks: &[Token]) -> Result<Vec<Statement>, ScriptError> {
    let mut p = Parser {
        toks,
        pos: 0,
        recursion: 0,
    };
    let mut out = Vec::new();
    while p.pos < toks.len() {
        if p.peek_is_end() {
            p.pos += 1;
            continue;
        }
        if out.len() >= MAX_STATEMENTS {
            return Err(p.error(&format!("a script has at most {MAX_STATEMENTS} statements")));
        }
        out.push(p.statement()?);
    }
    Ok(out)
}

fn too_deep(line: u32, col: u32) -> ScriptError {
    ScriptError {
        message: format!("an expression nests at most {MAX_DEPTH} levels; split it with let"),
        line,
        col,
    }
}

impl Parser<'_> {
    fn here(&self) -> (u32, u32) {
        self.toks
            .get(self.pos)
            .or_else(|| self.toks.last())
            .map_or((1, 1), |t| (t.line, t.col))
    }

    fn error(&self, message: &str) -> ScriptError {
        let (line, col) = self.here();
        ScriptError {
            message: message.to_string(),
            line,
            col,
        }
    }

    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos).map(|t| &t.tok)
    }

    fn peek_is_end(&self) -> bool {
        matches!(self.peek(), Some(Tok::End) | None)
    }

    fn eat(&mut self, punct: &str) -> bool {
        if matches!(self.peek(), Some(Tok::Punct(p)) if *p == punct) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, punct: &str, what: &str) -> Result<(), ScriptError> {
        if self.eat(punct) {
            Ok(())
        } else {
            Err(self.error(&format!("expected {punct:?} {what}")))
        }
    }

    fn ident(&mut self, what: &str) -> Result<String, ScriptError> {
        match self.peek() {
            Some(Tok::Ident(name)) if !KEYWORDS.contains(&name.as_str()) => {
                let name = name.clone();
                self.pos += 1;
                Ok(name)
            }
            _ => Err(self.error(&format!("expected {what}"))),
        }
    }

    fn end_of_statement(&mut self) -> Result<(), ScriptError> {
        if self.peek_is_end() {
            self.pos += 1;
            Ok(())
        } else {
            Err(self.error("expected the end of the statement (a new line or ;)"))
        }
    }

    /// A node over `children`, refused when the tree would nest too deep.
    fn node(
        &self,
        expr: Expr,
        line: u32,
        col: u32,
        children: &[usize],
    ) -> Result<Node, ScriptError> {
        let depth = 1 + children.iter().copied().max().unwrap_or(0);
        if depth > MAX_DEPTH {
            return Err(too_deep(line, col));
        }
        Ok(Node {
            expr,
            line,
            col,
            depth,
        })
    }

    fn enter(&mut self) -> Result<(), ScriptError> {
        self.recursion += 1;
        if self.recursion > MAX_RECURSION {
            let (line, col) = self.here();
            return Err(too_deep(line, col));
        }
        Ok(())
    }

    fn statement(&mut self) -> Result<Statement, ScriptError> {
        let (line, col) = self.here();
        let stmt = match self.peek() {
            Some(Tok::Ident(word)) if word == "input" => {
                self.pos += 1;
                let name = self.ident("the input's name")?;
                self.expect("=", "after the input's name")?;
                let negative = self.eat("-");
                let default = match self.peek() {
                    Some(Tok::Num(v)) => *v,
                    _ => return Err(self.error("an input's default is a number")),
                };
                self.pos += 1;
                Stmt::Input {
                    name,
                    default: if negative { -default } else { default },
                }
            }
            Some(Tok::Ident(word)) if word == "let" => {
                self.pos += 1;
                let name = self.ident("the name after let")?;
                self.expect("=", "after the name")?;
                let value = self.expr()?;
                Stmt::Let { name, value }
            }
            _ => {
                let node = self.expr()?;
                if !matches!(node.expr, Expr::Call(..)) {
                    return Err(ScriptError {
                        message: "a statement is let, input or a call such as plot_line(...)"
                            .into(),
                        line,
                        col,
                    });
                }
                Stmt::Do(node)
            }
        };
        self.end_of_statement()?;
        Ok(Statement { stmt, line, col })
    }

    fn expr(&mut self) -> Result<Node, ScriptError> {
        self.enter()?;
        let result = self.ternary();
        self.recursion -= 1;
        result
    }

    fn ternary(&mut self) -> Result<Node, ScriptError> {
        let cond = self.binary(0)?;
        if self.eat("?") {
            let yes = self.expr()?;
            self.expect(":", "in a ? b : c")?;
            let no = self.expr()?;
            let depths = [cond.depth, yes.depth, no.depth];
            let (line, col) = (cond.line, cond.col);
            let expr = Expr::Cond(Box::new(cond.expr), Box::new(yes.expr), Box::new(no.expr));
            return self.node(expr, line, col, &depths);
        }
        Ok(cond)
    }

    /// The operator at the cursor and its precedence (higher binds tighter).
    fn binary_op(&self) -> Option<(&'static str, u8)> {
        match self.peek()? {
            Tok::Ident(w) if w == "or" => Some(("or", 1)),
            Tok::Ident(w) if w == "and" => Some(("and", 2)),
            Tok::Punct(p) => match *p {
                "==" | "!=" => Some((p, 3)),
                "<" | "<=" | ">" | ">=" => Some((p, 4)),
                "+" | "-" => Some((p, 5)),
                "*" | "/" | "%" => Some((p, 6)),
                _ => None,
            },
            _ => None,
        }
    }

    /// Operators binding tighter than `min`, left to right.
    fn binary(&mut self, min: u8) -> Result<Node, ScriptError> {
        let mut left = self.unary()?;
        while let Some((op, prec)) = self.binary_op() {
            if prec <= min {
                break;
            }
            self.pos += 1;
            let right = self.binary(prec)?;
            let depths = [left.depth, right.depth];
            let (line, col) = (left.line, left.col);
            let expr = Expr::Binary(op, Box::new(left.expr), Box::new(right.expr));
            left = self.node(expr, line, col, &depths)?;
        }
        Ok(left)
    }

    fn unary(&mut self) -> Result<Node, ScriptError> {
        self.enter()?;
        let result = self.unary_inner();
        self.recursion -= 1;
        result
    }

    fn unary_inner(&mut self) -> Result<Node, ScriptError> {
        let (line, col) = self.here();
        if self.eat("-") {
            let inner = self.unary()?;
            let depth = inner.depth;
            return self.node(Expr::Unary("-", Box::new(inner.expr)), line, col, &[depth]);
        }
        if matches!(self.peek(), Some(Tok::Ident(w)) if w == "not") {
            self.pos += 1;
            // `not a > b` is `not (a > b)`; `not a and b` is `(not a) and b`
            let inner = self.binary(2)?;
            let depth = inner.depth;
            return self.node(
                Expr::Unary("not", Box::new(inner.expr)),
                line,
                col,
                &[depth],
            );
        }
        self.postfix()
    }

    fn postfix(&mut self) -> Result<Node, ScriptError> {
        let mut node = self.primary()?;
        while self.eat("[") {
            let back = self.expr()?;
            self.expect("]", "after the bars back")?;
            let depths = [node.depth, back.depth];
            let (line, col) = (node.line, node.col);
            let expr = Expr::Index(Box::new(node.expr), Box::new(back.expr));
            node = self.node(expr, line, col, &depths)?;
        }
        Ok(node)
    }

    fn primary(&mut self) -> Result<Node, ScriptError> {
        let (line, col) = self.here();
        match self.peek().cloned() {
            Some(Tok::Num(v)) => {
                self.pos += 1;
                self.node(Expr::Num(v), line, col, &[])
            }
            Some(Tok::Str(s)) => {
                self.pos += 1;
                self.node(Expr::Str(s), line, col, &[])
            }
            Some(Tok::Ident(word)) if word == "true" || word == "false" => {
                self.pos += 1;
                let v = if word == "true" { 1.0 } else { 0.0 };
                self.node(Expr::Num(v), line, col, &[])
            }
            Some(Tok::Ident(name)) if !KEYWORDS.contains(&name.as_str()) => {
                self.pos += 1;
                if !self.eat("(") {
                    return self.node(Expr::Var(name, (line, col)), line, col, &[]);
                }
                let mut args = Vec::new();
                let mut depths = Vec::new();
                if !self.eat(")") {
                    loop {
                        let arg = self.expr()?;
                        depths.push(arg.depth);
                        args.push(arg.expr);
                        if self.eat(")") {
                            break;
                        }
                        self.expect(",", "between arguments")?;
                    }
                }
                self.node(Expr::Call(name, args, (line, col)), line, col, &depths)
            }
            Some(Tok::Punct("(")) => {
                self.pos += 1;
                let inner = self.expr()?;
                self.expect(")", "to close the parenthesis")?;
                Ok(inner)
            }
            _ => Err(self.error("expected a number, a name, a call or (")),
        }
    }
}

//! Three-layer message filtering pipeline for Kafka scanning.
//!
//! Layer 1: Exact key or RE2-style regex (`regex::Regex`) on UTF-8 key.
//! Layer 2: Boolean keyword expression (`AND` / `OR` / `NOT` + parentheses + quotes)
//!          over searchable text (`key + value + headers`), configurable case sensitivity.
//! Layer 3: Zero-dependency safe JSON/field expression AST operating on
//!          `{ key, value, headers, partition, offset, timestamp, size }`,
//!          with shorthand fallback to `.value.<path>` for non-reserved roots.

use std::collections::HashMap;

use base64::Engine as _;
use regex::Regex;
use serde_json::Value;

use crate::mq::types::{KafkaHeaderEntry, KafkaScanFilter, KafkaScannedMessage};

/// Values larger than 1 MiB are truncated to 64 KiB in display previews.
pub const MAX_FULL_DISPLAY_VALUE_BYTES: usize = 1024 * 1024;
pub const TRUNCATED_DISPLAY_VALUE_BYTES: usize = 64 * 1024;

/// Raw wire-level Kafka record (shared by direct broker fetch and SQLite cache).
#[derive(Debug, Clone)]
pub struct RawKafkaRecord {
    pub partition: i32,
    pub offset: i64,
    pub timestamp: i64,
    pub key: Option<Vec<u8>>,
    pub value: Option<Vec<u8>>,
    pub raw_value_size: usize,
    pub raw_value_truncated: bool,
    pub headers: Vec<(String, Vec<u8>)>,
}

impl RawKafkaRecord {
    pub fn logical_size(&self) -> usize {
        let mut s = self.key.as_ref().map_or(0, Vec::len) + self.raw_value_size;
        for (k, v) in &self.headers {
            s += k.len() + v.len();
        }
        s
    }
}

/// Compiled three-layer filter. Fails fast on invalid regex or expression syntax.
pub struct CompiledKafkaFilter {
    exact_key: Option<String>,
    key_regex: Option<Regex>,
    keyword_raw: Option<String>,
    keyword_ast: Option<KwNode>,
    ignore_case: bool,
    expr_ast: Option<ExprNode>,
}

impl CompiledKafkaFilter {
    pub fn compile(cfg: &KafkaScanFilter) -> Result<Self, String> {
        let exact_key = cfg.key.as_ref().filter(|s| !s.is_empty()).cloned();
        let key_regex = match cfg.key_regex.as_ref().filter(|s| !s.is_empty()) {
            Some(pattern) => Some(Regex::new(pattern).map_err(|e| format!("Invalid key regex '{pattern}': {e}"))?),
            None => None,
        };

        let ignore_case = cfg.ignore_case.unwrap_or(true);
        let keyword_raw = cfg.keyword.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| {
            if ignore_case {
                s.to_lowercase()
            } else {
                s.to_string()
            }
        });
        let keyword_ast = keyword_raw.as_deref().and_then(compile_keyword);

        let expr_ast = match cfg.expr.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            Some(source) => Some(compile_expr(source)?),
            None => None,
        };

        Ok(Self { exact_key, key_regex, keyword_raw, keyword_ast, ignore_case, expr_ast })
    }

    pub fn has_key_filter(&self) -> bool {
        self.exact_key.is_some() || self.key_regex.is_some()
    }

    /// Evaluates all three filter layers on `record`.
    /// Increments `skipped_non_utf8_key` when a non-UTF-8 binary key is encountered.
    pub fn apply(&self, record: &RawKafkaRecord, skipped_non_utf8_key: &mut u64) -> Option<KafkaScannedMessage> {
        // 1. Decode key losslessly (UTF-8 or `hex:` prefix for binary keys).
        let (key_display, key_utf8) = match record.key.as_deref() {
            None => (None, Some("")),
            Some(bytes) => match std::str::from_utf8(bytes) {
                Ok(s) => (Some(s.to_string()), Some(s)),
                Err(_) => {
                    *skipped_non_utf8_key += 1;
                    if self.has_key_filter() {
                        return None;
                    }
                    (Some(format!("hex:{}", hex_encode(bytes))), None)
                }
            },
        };

        // Layer 1: Key exact / regex match.
        if let Some(expected) = &self.exact_key {
            if key_utf8 != Some(expected.as_str()) {
                return None;
            }
        }
        if let Some(re) = &self.key_regex {
            let k = key_utf8.unwrap_or("");
            if !re.is_match(k) {
                return None;
            }
        }

        // Decode headers preserving order and duplicate keys; non-UTF-8 renders as `hex:...`.
        let mut header_entries = Vec::with_capacity(record.headers.len());
        let mut headers_map = HashMap::with_capacity(record.headers.len());
        for (hk, hv) in &record.headers {
            let (val_str, is_binary) = match std::str::from_utf8(hv) {
                Ok(s) => (s.to_string(), false),
                Err(_) => (format!("hex:{}", hex_encode(hv)), true),
            };
            headers_map.insert(hk.clone(), val_str.clone());
            header_entries.push(KafkaHeaderEntry { key: hk.clone(), value: val_str, is_binary });
        }

        // Decode full value (for filtering) as UTF-8 / JSON when valid.
        let value_bytes = record.value.as_deref().unwrap_or(&[]);
        let full_text_opt = std::str::from_utf8(value_bytes).ok();
        let parsed_json_opt: Option<Value> = if self.expr_ast.is_some() {
            full_text_opt.and_then(|s| serde_json::from_str::<Value>(s).ok())
        } else {
            None
        };

        // Layer 2: Keyword boolean expression over key + value + headers.
        if let Some(raw_kw) = &self.keyword_raw {
            let search_text =
                build_search_text(key_display.as_deref().unwrap_or(""), full_text_opt, value_bytes, &header_entries);
            let matched = if self.ignore_case {
                let search_lower = search_text.to_lowercase();
                match &self.keyword_ast {
                    Some(ast) => ast.eval_lowered(&search_lower),
                    None => search_lower.contains(raw_kw.as_str()),
                }
            } else {
                match &self.keyword_ast {
                    Some(ast) => ast.eval(&search_text, false),
                    None => search_text.contains(raw_kw.as_str()),
                }
            };
            if !matched {
                return None;
            }
        }

        // Layer 3: Safe field expression over message context.
        if let Some(expr) = &self.expr_ast {
            let ctx = ExprContext {
                record,
                key_display: key_display.as_deref(),
                value_json: parsed_json_opt.as_ref(),
                value_text: full_text_opt,
                headers: &header_entries,
            };
            if !expr.eval_truthy(&ctx) {
                return None;
            }
        }

        // Build output preview with >1 MiB -> 64 KiB truncation protection.
        let mut value_truncated = record.raw_value_truncated;
        let display_bytes: &[u8] = if value_bytes.len() > MAX_FULL_DISPLAY_VALUE_BYTES {
            value_truncated = true;
            &value_bytes[..TRUNCATED_DISPLAY_VALUE_BYTES]
        } else {
            value_bytes
        };

        let payload_base64 = base64::engine::general_purpose::STANDARD.encode(display_bytes);
        let payload_text = if value_truncated {
            // Trim cleanly to UTF-8 boundary when truncating UTF-8 text.
            if full_text_opt.is_some() {
                Some(utf8_prefix(display_bytes).to_string())
            } else {
                None
            }
        } else {
            full_text_opt.map(String::from)
        };

        Some(KafkaScannedMessage {
            partition: record.partition,
            offset: record.offset,
            timestamp: record.timestamp,
            key: key_display,
            key_is_binary: key_utf8.is_none() && record.key.is_some(),
            headers: headers_map,
            header_entries,
            payload_base64,
            payload_text,
            size: record.logical_size() as u64,
            value_truncated,
        })
    }
}

fn utf8_prefix(bytes: &[u8]) -> &str {
    match std::str::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => std::str::from_utf8(&bytes[..e.valid_up_to()]).unwrap_or(""),
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn build_search_text(key: &str, value_text: Option<&str>, value_bytes: &[u8], headers: &[KafkaHeaderEntry]) -> String {
    let mut out = String::with_capacity(key.len() + value_bytes.len().min(4096) + headers.len() * 32);
    out.push_str(key);
    out.push(' ');
    if let Some(t) = value_text {
        out.push_str(t);
    } else if !value_bytes.is_empty() {
        out.push_str(&String::from_utf8_lossy(value_bytes));
    }
    for h in headers {
        out.push(' ');
        out.push_str(&h.key);
        out.push(':');
        out.push_str(&h.value);
    }
    out
}

// ===========================================================================
// Layer 2: Keyword boolean expression parser (OR < AND < NOT < parens / term)
// ===========================================================================

#[derive(Debug, Clone)]
enum KwNode {
    Term(String),
    Not(Box<KwNode>),
    And(Box<KwNode>, Box<KwNode>),
    Or(Box<KwNode>, Box<KwNode>),
}

impl KwNode {
    fn eval(&self, text: &str, ignore_case: bool) -> bool {
        if ignore_case {
            return self.eval_lowered(&text.to_lowercase());
        }
        match self {
            KwNode::Term(w) => text.contains(w.as_str()),
            KwNode::Not(child) => !child.eval(text, false),
            KwNode::And(l, r) => l.eval(text, false) && r.eval(text, false),
            KwNode::Or(l, r) => l.eval(text, false) || r.eval(text, false),
        }
    }

    fn eval_lowered(&self, lowered_text: &str) -> bool {
        match self {
            KwNode::Term(w) => lowered_text.contains(w.as_str()),
            KwNode::Not(child) => !child.eval_lowered(lowered_text),
            KwNode::And(l, r) => l.eval_lowered(lowered_text) && r.eval_lowered(lowered_text),
            KwNode::Or(l, r) => l.eval_lowered(lowered_text) || r.eval_lowered(lowered_text),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum KwTok {
    LParen,
    RParen,
    And,
    Or,
    Not,
    Word(String),
}

fn tokenize_kw(s: &str) -> Vec<KwTok> {
    let mut toks = Vec::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    let n = chars.len();
    while i < n {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == '(' {
            toks.push(KwTok::LParen);
            i += 1;
        } else if c == ')' {
            toks.push(KwTok::RParen);
            i += 1;
        } else if c == '"' || c == '\'' {
            let quote = c;
            i += 1;
            let mut word = String::new();
            while i < n && chars[i] != quote {
                if chars[i] == '\\' && i + 1 < n {
                    i += 1;
                }
                word.push(chars[i]);
                i += 1;
            }
            if i < n {
                i += 1;
            }
            toks.push(KwTok::Word(word));
        } else {
            let mut word = String::new();
            while i < n && !chars[i].is_whitespace() && !matches!(chars[i], '(' | ')' | '"' | '\'') {
                word.push(chars[i]);
                i += 1;
            }
            match word.to_ascii_uppercase().as_str() {
                "AND" => toks.push(KwTok::And),
                "OR" => toks.push(KwTok::Or),
                "NOT" => toks.push(KwTok::Not),
                _ => toks.push(KwTok::Word(word)),
            }
        }
    }
    toks
}

struct KwParser {
    toks: Vec<KwTok>,
    pos: usize,
}

impl KwParser {
    fn peek(&self) -> Option<&KwTok> {
        self.toks.get(self.pos)
    }

    fn next(&mut self) -> Option<KwTok> {
        if self.pos < self.toks.len() {
            let idx = self.pos;
            self.pos += 1;
            // Clone-free swap isn't needed for short queries; clone small token.
            Some(match &self.toks[idx] {
                KwTok::LParen => KwTok::LParen,
                KwTok::RParen => KwTok::RParen,
                KwTok::And => KwTok::And,
                KwTok::Or => KwTok::Or,
                KwTok::Not => KwTok::Not,
                KwTok::Word(w) => KwTok::Word(w.clone()),
            })
        } else {
            None
        }
    }

    fn parse_or(&mut self) -> Option<KwNode> {
        let mut left = self.parse_and()?;
        while matches!(self.peek(), Some(KwTok::Or)) {
            self.next();
            let right = self.parse_and()?;
            left = KwNode::Or(Box::new(left), Box::new(right));
        }
        Some(left)
    }

    fn parse_and(&mut self) -> Option<KwNode> {
        let mut left = self.parse_not()?;
        while matches!(self.peek(), Some(KwTok::And)) {
            self.next();
            let right = self.parse_not()?;
            left = KwNode::And(Box::new(left), Box::new(right));
        }
        Some(left)
    }

    fn parse_not(&mut self) -> Option<KwNode> {
        if matches!(self.peek(), Some(KwTok::Not)) {
            self.next();
            let child = self.parse_not()?;
            return Some(KwNode::Not(Box::new(child)));
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Option<KwNode> {
        match self.next()? {
            KwTok::LParen => {
                let node = self.parse_or()?;
                if !matches!(self.next(), Some(KwTok::RParen)) {
                    return None;
                }
                Some(node)
            }
            KwTok::Word(w) => Some(KwNode::Term(w)),
            _ => None,
        }
    }
}

fn compile_keyword(expr: &str) -> Option<KwNode> {
    if expr.trim().is_empty() {
        return None;
    }
    let toks = tokenize_kw(expr);
    if toks.is_empty() {
        return None;
    }
    let mut parser = KwParser { toks, pos: 0 };
    let node = parser.parse_or()?;
    if parser.pos != parser.toks.len() {
        return None;
    }
    Some(node)
}

// ===========================================================================
// Layer 3: Zero-dependency safe JSON/field expression engine
// ===========================================================================

struct ExprContext<'a> {
    record: &'a RawKafkaRecord,
    key_display: Option<&'a str>,
    value_json: Option<&'a Value>,
    value_text: Option<&'a str>,
    headers: &'a [KafkaHeaderEntry],
}

#[derive(Debug, Clone)]
enum PathSeg {
    Field(String),
    Index(usize),
}

#[derive(Debug, Clone, Copy)]
enum NumVal {
    Int(i64),
    UInt(u64),
    Float(f64),
}

impl NumVal {
    fn cmp_num(self, other: Self) -> Option<std::cmp::Ordering> {
        match (self, other) {
            (NumVal::Int(a), NumVal::Int(b)) => Some(a.cmp(&b)),
            (NumVal::UInt(a), NumVal::UInt(b)) => Some(a.cmp(&b)),
            (NumVal::Int(a), NumVal::UInt(b)) => Some((a as i128).cmp(&(b as i128))),
            (NumVal::UInt(a), NumVal::Int(b)) => Some((a as i128).cmp(&(b as i128))),
            (a, b) => a.to_f64().partial_cmp(&b.to_f64()),
        }
    }

    fn to_f64(self) -> f64 {
        match self {
            NumVal::Int(n) => n as f64,
            NumVal::UInt(n) => n as f64,
            NumVal::Float(n) => n,
        }
    }
}

#[derive(Debug, Clone)]
enum ExprVal {
    Null,
    Bool(bool),
    Int(i64),
    UInt(u64),
    Number(f64),
    String(String),
    Json(Value),
    List(Vec<ExprVal>),
}

impl ExprVal {
    fn from_json(v: &Value) -> Self {
        match v {
            Value::Null => ExprVal::Null,
            Value::Bool(b) => ExprVal::Bool(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    ExprVal::Int(i)
                } else if let Some(u) = n.as_u64() {
                    ExprVal::UInt(u)
                } else if let Some(f) = n.as_f64() {
                    ExprVal::Number(f)
                } else {
                    ExprVal::String(n.to_string())
                }
            }
            Value::String(s) => ExprVal::String(s.clone()),
            other => ExprVal::Json(other.clone()),
        }
    }

    fn is_truthy(&self) -> bool {
        match self {
            ExprVal::Null => false,
            ExprVal::Bool(b) => *b,
            ExprVal::Int(n) => *n != 0,
            ExprVal::UInt(n) => *n != 0,
            ExprVal::Number(n) => *n != 0.0 && !n.is_nan(),
            ExprVal::String(s) => !s.is_empty() && s != "false" && s != "null",
            ExprVal::Json(v) => match v {
                Value::Null => false,
                Value::Bool(b) => *b,
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        i != 0
                    } else if let Some(u) = n.as_u64() {
                        u != 0
                    } else {
                        n.as_f64().is_some_and(|x| x != 0.0)
                    }
                }
                Value::String(s) => !s.is_empty(),
                Value::Array(a) => !a.is_empty(),
                Value::Object(m) => !m.is_empty(),
            },
            ExprVal::List(items) => !items.is_empty(),
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            ExprVal::String(s) => Some(s.as_str()),
            ExprVal::Json(Value::String(s)) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_num(&self) -> Option<NumVal> {
        match self {
            ExprVal::Int(n) => Some(NumVal::Int(*n)),
            ExprVal::UInt(n) => Some(NumVal::UInt(*n)),
            ExprVal::Number(n) => Some(NumVal::Float(*n)),
            ExprVal::Json(Value::Number(n)) => {
                if let Some(i) = n.as_i64() {
                    Some(NumVal::Int(i))
                } else if let Some(u) = n.as_u64() {
                    Some(NumVal::UInt(u))
                } else {
                    n.as_f64().map(NumVal::Float)
                }
            }
            _ => None,
        }
    }

    fn equals(&self, other: &ExprVal) -> bool {
        match (self, other) {
            (ExprVal::Null, ExprVal::Null) => true,
            (ExprVal::Bool(a), ExprVal::Bool(b)) => a == b,
            (ExprVal::String(a), ExprVal::String(b)) => a == b,
            (ExprVal::Json(a), ExprVal::Json(b)) => a == b,
            _ => {
                if let (Some(a), Some(b)) = (self.as_num(), other.as_num()) {
                    a.cmp_num(b) == Some(std::cmp::Ordering::Equal)
                } else if let (Some(a), Some(b)) = (self.as_str(), other.as_str()) {
                    a == b
                } else {
                    false
                }
            }
        }
    }

    fn cmp_ord(&self, other: &ExprVal) -> Option<std::cmp::Ordering> {
        if let (Some(a), Some(b)) = (self.as_num(), other.as_num()) {
            return a.cmp_num(b);
        }
        if let (Some(a), Some(b)) = (self.as_str(), other.as_str()) {
            return Some(a.cmp(b));
        }
        None
    }
}

#[derive(Debug, Clone)]
enum CmpOp {
    Eq,
    Ne,
    Gt,
    Ge,
    Lt,
    Le,
    Contains,
    StartsWith,
    EndsWith,
    In,
}

#[derive(Debug, Clone)]
enum ExprNode {
    Literal(ExprVal),
    Path(Vec<PathSeg>),
    List(Vec<ExprNode>),
    Not(Box<ExprNode>),
    And(Box<ExprNode>, Box<ExprNode>),
    Or(Box<ExprNode>, Box<ExprNode>),
    Cmp(Box<ExprNode>, CmpOp, Box<ExprNode>),
    Matches(Box<ExprNode>, Regex),
}

impl ExprNode {
    fn eval_truthy(&self, ctx: &ExprContext<'_>) -> bool {
        self.eval(ctx).is_truthy()
    }

    fn eval(&self, ctx: &ExprContext<'_>) -> ExprVal {
        match self {
            ExprNode::Literal(v) => v.clone(),
            ExprNode::Path(segs) => resolve_path(ctx, segs),
            ExprNode::List(items) => ExprVal::List(items.iter().map(|n| n.eval(ctx)).collect()),
            ExprNode::Not(child) => ExprVal::Bool(!child.eval_truthy(ctx)),
            ExprNode::And(l, r) => ExprVal::Bool(l.eval_truthy(ctx) && r.eval_truthy(ctx)),
            ExprNode::Or(l, r) => ExprVal::Bool(l.eval_truthy(ctx) || r.eval_truthy(ctx)),
            ExprNode::Matches(lhs, re) => {
                let lv = lhs.eval(ctx);
                ExprVal::Bool(lv.as_str().is_some_and(|s| re.is_match(s)))
            }
            ExprNode::Cmp(l, op, r) => {
                let lv = l.eval(ctx);
                let rv = r.eval(ctx);
                let res = match op {
                    CmpOp::Eq => lv.equals(&rv),
                    CmpOp::Ne => !lv.equals(&rv),
                    CmpOp::Gt => lv.cmp_ord(&rv) == Some(std::cmp::Ordering::Greater),
                    CmpOp::Ge => {
                        matches!(lv.cmp_ord(&rv), Some(std::cmp::Ordering::Greater | std::cmp::Ordering::Equal))
                    }
                    CmpOp::Lt => lv.cmp_ord(&rv) == Some(std::cmp::Ordering::Less),
                    CmpOp::Le => matches!(lv.cmp_ord(&rv), Some(std::cmp::Ordering::Less | std::cmp::Ordering::Equal)),
                    CmpOp::Contains => match (&lv, &rv) {
                        (ExprVal::String(h), ExprVal::String(n)) => h.contains(n.as_str()),
                        (ExprVal::Json(Value::Array(arr)), needle) => {
                            arr.iter().any(|item| ExprVal::from_json(item).equals(needle))
                        }
                        _ => false,
                    },
                    CmpOp::StartsWith => match (lv.as_str(), rv.as_str()) {
                        (Some(h), Some(p)) => h.starts_with(p),
                        _ => false,
                    },
                    CmpOp::EndsWith => match (lv.as_str(), rv.as_str()) {
                        (Some(h), Some(s)) => h.ends_with(s),
                        _ => false,
                    },
                    CmpOp::In => match rv {
                        ExprVal::List(items) => items.iter().any(|item| lv.equals(item)),
                        ExprVal::Json(Value::Array(arr)) => arr.iter().any(|item| lv.equals(&ExprVal::from_json(item))),
                        _ => false,
                    },
                };
                ExprVal::Bool(res)
            }
        }
    }
}

fn resolve_path(ctx: &ExprContext<'_>, segs: &[PathSeg]) -> ExprVal {
    if segs.is_empty() {
        return match ctx.value_json {
            Some(v) => ExprVal::from_json(v),
            None => ctx.value_text.map(|s| ExprVal::String(s.to_string())).unwrap_or(ExprVal::Null),
        };
    }

    match &segs[0] {
        PathSeg::Field(root) => match root.as_str() {
            "key" => {
                if segs.len() == 1 {
                    ctx.key_display.map(|s| ExprVal::String(s.to_string())).unwrap_or(ExprVal::Null)
                } else {
                    ExprVal::Null
                }
            }
            "partition" => {
                if segs.len() == 1 {
                    ExprVal::Int(ctx.record.partition as i64)
                } else {
                    ExprVal::Null
                }
            }
            "offset" => {
                if segs.len() == 1 {
                    ExprVal::Int(ctx.record.offset)
                } else {
                    ExprVal::Null
                }
            }
            "timestamp" => {
                if segs.len() == 1 {
                    ExprVal::Int(ctx.record.timestamp)
                } else {
                    ExprVal::Null
                }
            }
            "size" => {
                if segs.len() == 1 {
                    ExprVal::UInt(ctx.record.logical_size() as u64)
                } else {
                    ExprVal::Null
                }
            }
            "headers" => {
                if segs.len() == 1 {
                    let mut map = serde_json::Map::new();
                    for h in ctx.headers {
                        map.insert(h.key.clone(), Value::String(h.value.clone()));
                    }
                    ExprVal::Json(Value::Object(map))
                } else if let PathSeg::Field(hkey) = &segs[1] {
                    ctx.headers
                        .iter()
                        .rev()
                        .find(|h| h.key == *hkey)
                        .map(|h| ExprVal::String(h.value.clone()))
                        .unwrap_or(ExprVal::Null)
                } else {
                    ExprVal::Null
                }
            }
            "value" => resolve_json_value(ctx.value_json, ctx.value_text, &segs[1..]),
            // Shorthand fallback: `.amount` -> `.value.amount`
            _ => resolve_json_value(ctx.value_json, ctx.value_text, segs),
        },
        PathSeg::Index(_) => resolve_json_value(ctx.value_json, ctx.value_text, segs),
    }
}

fn resolve_json_value(json: Option<&Value>, text: Option<&str>, segs: &[PathSeg]) -> ExprVal {
    if segs.is_empty() {
        return match json {
            Some(v) => ExprVal::from_json(v),
            None => text.map(|s| ExprVal::String(s.to_string())).unwrap_or(ExprVal::Null),
        };
    }
    let Some(mut cur) = json else {
        return ExprVal::Null;
    };
    for seg in segs {
        match seg {
            PathSeg::Field(key) => {
                if let Value::Object(map) = cur {
                    match map.get(key) {
                        Some(next) => cur = next,
                        None => return ExprVal::Null,
                    }
                } else {
                    return ExprVal::Null;
                }
            }
            PathSeg::Index(idx) => {
                if let Value::Array(arr) = cur {
                    match arr.get(*idx) {
                        Some(next) => cur = next,
                        None => return ExprVal::Null,
                    }
                } else {
                    return ExprVal::Null;
                }
            }
        }
    }
    ExprVal::from_json(cur)
}

#[derive(Debug, Clone, PartialEq)]
enum ExprTok {
    LParen,
    RParen,
    LBracket,
    RBracket,
    Comma,
    Dot,
    Eq,
    Ne,
    Gt,
    Ge,
    Lt,
    Le,
    And,
    Or,
    Not,
    Contains,
    StartsWith,
    EndsWith,
    Matches,
    In,
    Null,
    Bool(bool),
    Int(i64),
    UInt(u64),
    Number(f64),
    String(String),
    Ident(String),
}

fn tokenize_expr(input: &str) -> Result<Vec<ExprTok>, String> {
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    let mut i = 0;
    let mut toks = Vec::new();

    while i < n {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        match c {
            '(' => {
                toks.push(ExprTok::LParen);
                i += 1;
            }
            ')' => {
                toks.push(ExprTok::RParen);
                i += 1;
            }
            '[' => {
                toks.push(ExprTok::LBracket);
                i += 1;
            }
            ']' => {
                toks.push(ExprTok::RBracket);
                i += 1;
            }
            ',' => {
                toks.push(ExprTok::Comma);
                i += 1;
            }
            '.' => {
                toks.push(ExprTok::Dot);
                i += 1;
            }
            '=' if i + 1 < n && chars[i + 1] == '=' => {
                toks.push(ExprTok::Eq);
                i += 2;
            }
            '!' if i + 1 < n && chars[i + 1] == '=' => {
                toks.push(ExprTok::Ne);
                i += 2;
            }
            '!' => {
                toks.push(ExprTok::Not);
                i += 1;
            }
            '>' if i + 1 < n && chars[i + 1] == '=' => {
                toks.push(ExprTok::Ge);
                i += 2;
            }
            '>' => {
                toks.push(ExprTok::Gt);
                i += 1;
            }
            '<' if i + 1 < n && chars[i + 1] == '=' => {
                toks.push(ExprTok::Le);
                i += 2;
            }
            '<' => {
                toks.push(ExprTok::Lt);
                i += 1;
            }
            '&' if i + 1 < n && chars[i + 1] == '&' => {
                toks.push(ExprTok::And);
                i += 2;
            }
            '|' if i + 1 < n && chars[i + 1] == '|' => {
                toks.push(ExprTok::Or);
                i += 2;
            }
            '"' | '\'' => {
                let quote = c;
                i += 1;
                let mut s = String::new();
                let mut closed = false;
                while i < n {
                    if chars[i] == '\\' && i + 1 < n {
                        i += 1;
                        match chars[i] {
                            'n' => s.push('\n'),
                            'r' => s.push('\r'),
                            't' => s.push('\t'),
                            other => s.push(other),
                        }
                        i += 1;
                    } else if chars[i] == quote {
                        i += 1;
                        closed = true;
                        break;
                    } else {
                        s.push(chars[i]);
                        i += 1;
                    }
                }
                if !closed {
                    return Err("Unterminated string literal in expression".to_string());
                }
                toks.push(ExprTok::String(s));
            }
            '-' | '0'..='9' if c.is_ascii_digit() || (c == '-' && i + 1 < n && chars[i + 1].is_ascii_digit()) => {
                let start = i;
                if c == '-' {
                    i += 1;
                }
                let mut has_dot = false;
                while i < n && (chars[i].is_ascii_digit() || (chars[i] == '.' && !has_dot)) {
                    if chars[i] == '.' {
                        has_dot = true;
                    }
                    i += 1;
                }
                let raw: String = chars[start..i].iter().collect();
                if !has_dot {
                    if let Ok(v) = raw.parse::<i64>() {
                        toks.push(ExprTok::Int(v));
                    } else if let Ok(v) = raw.parse::<u64>() {
                        toks.push(ExprTok::UInt(v));
                    } else {
                        let num = raw.parse::<f64>().map_err(|_| format!("Invalid number literal '{raw}'"))?;
                        toks.push(ExprTok::Number(num));
                    }
                } else {
                    let num = raw.parse::<f64>().map_err(|_| format!("Invalid number literal '{raw}'"))?;
                    toks.push(ExprTok::Number(num));
                }
            }
            c if c.is_alphabetic() || c == '_' || c == '$' => {
                let start = i;
                while i < n && (chars[i].is_alphanumeric() || matches!(chars[i], '_' | '-')) {
                    i += 1;
                }
                let ident: String = chars[start..i].iter().collect();
                let tok = match ident.to_ascii_lowercase().as_str() {
                    "and" => ExprTok::And,
                    "or" => ExprTok::Or,
                    "not" => ExprTok::Not,
                    "true" => ExprTok::Bool(true),
                    "false" => ExprTok::Bool(false),
                    "null" => ExprTok::Null,
                    "contains" => ExprTok::Contains,
                    "startswith" => ExprTok::StartsWith,
                    "endswith" => ExprTok::EndsWith,
                    "matches" => ExprTok::Matches,
                    "in" => ExprTok::In,
                    _ => ExprTok::Ident(ident),
                };
                toks.push(tok);
            }
            other => {
                return Err(format!("Unexpected character '{other}' in expression at position {i}"));
            }
        }
    }
    Ok(toks)
}

struct ExprParser {
    toks: Vec<ExprTok>,
    pos: usize,
}

impl ExprParser {
    fn peek(&self) -> Option<&ExprTok> {
        self.toks.get(self.pos)
    }

    fn next(&mut self) -> Option<ExprTok> {
        if self.pos < self.toks.len() {
            let tok = self.toks[self.pos].clone();
            self.pos += 1;
            Some(tok)
        } else {
            None
        }
    }

    fn parse_or(&mut self) -> Result<ExprNode, String> {
        let mut left = self.parse_and()?;
        while matches!(self.peek(), Some(ExprTok::Or)) {
            self.next();
            let right = self.parse_and()?;
            left = ExprNode::Or(Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<ExprNode, String> {
        let mut left = self.parse_not()?;
        while matches!(self.peek(), Some(ExprTok::And)) {
            self.next();
            let right = self.parse_not()?;
            left = ExprNode::And(Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn parse_not(&mut self) -> Result<ExprNode, String> {
        if matches!(self.peek(), Some(ExprTok::Not)) {
            self.next();
            let child = self.parse_not()?;
            return Ok(ExprNode::Not(Box::new(child)));
        }
        self.parse_comparison()
    }

    fn parse_comparison(&mut self) -> Result<ExprNode, String> {
        let left = self.parse_primary()?;
        if matches!(self.peek(), Some(ExprTok::Matches)) {
            self.next();
            let rhs = self.parse_primary()?;
            let pattern = match rhs {
                ExprNode::Literal(ExprVal::String(s)) => s,
                _ => return Err("Right-hand side of 'matches' must be a regex string literal".to_string()),
            };
            let re = Regex::new(&pattern).map_err(|e| format!("Invalid regex in expression '{pattern}': {e}"))?;
            return Ok(ExprNode::Matches(Box::new(left), re));
        }

        let op = match self.peek() {
            Some(ExprTok::Eq) => Some(CmpOp::Eq),
            Some(ExprTok::Ne) => Some(CmpOp::Ne),
            Some(ExprTok::Gt) => Some(CmpOp::Gt),
            Some(ExprTok::Ge) => Some(CmpOp::Ge),
            Some(ExprTok::Lt) => Some(CmpOp::Lt),
            Some(ExprTok::Le) => Some(CmpOp::Le),
            Some(ExprTok::Contains) => Some(CmpOp::Contains),
            Some(ExprTok::StartsWith) => Some(CmpOp::StartsWith),
            Some(ExprTok::EndsWith) => Some(CmpOp::EndsWith),
            Some(ExprTok::In) => Some(CmpOp::In),
            _ => None,
        };
        if let Some(op) = op {
            self.next();
            let right = self.parse_primary()?;
            return Ok(ExprNode::Cmp(Box::new(left), op, Box::new(right)));
        }
        Ok(left)
    }

    fn parse_primary(&mut self) -> Result<ExprNode, String> {
        match self.peek().cloned() {
            Some(ExprTok::LParen) => {
                self.next();
                let node = self.parse_or()?;
                if !matches!(self.next(), Some(ExprTok::RParen)) {
                    return Err("Missing closing ')' in expression".to_string());
                }
                Ok(node)
            }
            Some(ExprTok::LBracket) => {
                self.next();
                let mut items = Vec::new();
                if !matches!(self.peek(), Some(ExprTok::RBracket)) {
                    loop {
                        items.push(self.parse_primary()?);
                        if matches!(self.peek(), Some(ExprTok::Comma)) {
                            self.next();
                        } else {
                            break;
                        }
                    }
                }
                if !matches!(self.next(), Some(ExprTok::RBracket)) {
                    return Err("Missing closing ']' in list literal".to_string());
                }
                Ok(ExprNode::List(items))
            }
            Some(ExprTok::Null) => {
                self.next();
                Ok(ExprNode::Literal(ExprVal::Null))
            }
            Some(ExprTok::Bool(b)) => {
                self.next();
                Ok(ExprNode::Literal(ExprVal::Bool(b)))
            }
            Some(ExprTok::Int(n)) => {
                self.next();
                Ok(ExprNode::Literal(ExprVal::Int(n)))
            }
            Some(ExprTok::UInt(n)) => {
                self.next();
                Ok(ExprNode::Literal(ExprVal::UInt(n)))
            }
            Some(ExprTok::Number(n)) => {
                self.next();
                Ok(ExprNode::Literal(ExprVal::Number(n)))
            }
            Some(ExprTok::String(s)) => {
                self.next();
                Ok(ExprNode::Literal(ExprVal::String(s)))
            }
            Some(ExprTok::Dot) => self.parse_path(true),
            Some(ExprTok::Ident(_)) => self.parse_path(false),
            other => Err(format!("Unexpected token in expression: {other:?}")),
        }
    }

    fn parse_path(&mut self, leading_dot: bool) -> Result<ExprNode, String> {
        let mut segs = Vec::new();
        if leading_dot {
            self.next(); // consume '.'
            if let Some(name) = self.take_field_name() {
                segs.push(PathSeg::Field(name));
            }
        } else if let Some(ExprTok::Ident(ident)) = self.next() {
            if ident != "$" {
                segs.push(PathSeg::Field(ident));
            }
        }

        loop {
            match self.peek() {
                Some(ExprTok::Dot) => {
                    self.next();
                    let name = self
                        .take_field_name()
                        .ok_or_else(|| "Expected field name after '.' in expression".to_string())?;
                    segs.push(PathSeg::Field(name));
                }
                Some(ExprTok::LBracket) => {
                    self.next();
                    match self.next() {
                        Some(ExprTok::Int(n)) if n >= 0 => {
                            segs.push(PathSeg::Index(n as usize));
                        }
                        Some(ExprTok::UInt(n)) => {
                            segs.push(PathSeg::Index(n as usize));
                        }
                        Some(ExprTok::Number(n)) if n >= 0.0 && n.fract() == 0.0 => {
                            segs.push(PathSeg::Index(n as usize));
                        }
                        Some(ExprTok::String(s)) => {
                            segs.push(PathSeg::Field(s));
                        }
                        _ => {
                            return Err("Expected non-negative integer index or quoted field inside '[...]'".to_string())
                        }
                    }
                    if !matches!(self.next(), Some(ExprTok::RBracket)) {
                        return Err("Missing closing ']' in path expression".to_string());
                    }
                }
                _ => break,
            }
        }
        Ok(ExprNode::Path(segs))
    }

    fn take_field_name(&mut self) -> Option<String> {
        match self.peek().cloned() {
            Some(ExprTok::Ident(s)) => {
                self.next();
                Some(s)
            }
            Some(ExprTok::String(s)) => {
                self.next();
                Some(s)
            }
            // Allow keywords as JSON field names after a dot, e.g. `.in`, `.and`, `.null`
            Some(ExprTok::In) => {
                self.next();
                Some("in".to_string())
            }
            Some(ExprTok::Contains) => {
                self.next();
                Some("contains".to_string())
            }
            Some(ExprTok::Matches) => {
                self.next();
                Some("matches".to_string())
            }
            _ => None,
        }
    }
}

fn compile_expr(source: &str) -> Result<ExprNode, String> {
    let toks = tokenize_expr(source)?;
    if toks.is_empty() {
        return Err("Expression cannot be empty".to_string());
    }
    let mut parser = ExprParser { toks, pos: 0 };
    let node = parser.parse_or()?;
    if parser.pos != parser.toks.len() {
        return Err(format!("Unexpected trailing token in expression: {:?}", parser.toks[parser.pos]));
    }
    Ok(node)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_record() -> RawKafkaRecord {
        RawKafkaRecord {
            partition: 2,
            offset: 42,
            timestamp: 1_700_000_000_000,
            key: Some(b"order-1001".to_vec()),
            value: Some(
                br#"{"orderId":"A1001","amount":352.5,"status":"FAILED","items":[{"sku":"X1","qty":3}],"tags":["vip","retry"]}"#
                    .to_vec(),
            ),
            raw_value_size: 109,
            raw_value_truncated: false,
            headers: vec![
                ("traceId".to_string(), b"tr-999".to_vec()),
                ("x-env".to_string(), b"prod".to_vec()),
            ],
        }
    }

    #[test]
    fn layer1_key_exact_regex_and_non_utf8_handling() {
        let rec = sample_record();
        let f = CompiledKafkaFilter::compile(&KafkaScanFilter { key: Some("order-1001".into()), ..Default::default() })
            .unwrap();
        let mut skipped = 0;
        assert!(f.apply(&rec, &mut skipped).is_some());
        assert_eq!(skipped, 0);

        let f_re = CompiledKafkaFilter::compile(&KafkaScanFilter {
            key_regex: Some(r"^order-\d+$".into()),
            ..Default::default()
        })
        .unwrap();
        assert!(f_re.apply(&rec, &mut skipped).is_some());

        let mut bin_rec = sample_record();
        bin_rec.key = Some(vec![0xff, 0xfe]);
        assert!(f_re.apply(&bin_rec, &mut skipped).is_none());
        assert_eq!(skipped, 1);

        // Without key filter, non-UTF-8 key passes and renders as hex:.
        let f_empty = CompiledKafkaFilter::compile(&KafkaScanFilter::default()).unwrap();
        let msg = f_empty.apply(&bin_rec, &mut skipped).unwrap();
        assert_eq!(msg.key.as_deref(), Some("hex:fffe"));
        assert!(msg.key_is_binary);
    }

    #[test]
    fn layer2_keyword_boolean_expression() {
        let rec = sample_record();
        let mut skipped = 0;

        let f1 = CompiledKafkaFilter::compile(&KafkaScanFilter {
            keyword: Some(r#"FAILED AND (tr-999 OR missing) AND NOT "success""#.into()),
            ignore_case: Some(true),
            ..Default::default()
        })
        .unwrap();
        assert!(f1.apply(&rec, &mut skipped).is_some());

        let f2 = CompiledKafkaFilter::compile(&KafkaScanFilter {
            keyword: Some("failed".into()),
            ignore_case: Some(false),
            ..Default::default()
        })
        .unwrap();
        assert!(f2.apply(&rec, &mut skipped).is_none());
    }

    #[test]
    fn layer3_safe_expression_supports_shorthand_context_and_operators() {
        let rec = sample_record();
        let mut skipped = 0;

        for expr in [
            r#".amount > 100 and .status == "FAILED""#,
            r#".value.amount >= 352.5 && .headers.traceId == "tr-999""#,
            r#".headers["x-env"] in ["prod", "staging"]"#,
            r#".items[0].sku == "X1" and .items[0].qty == 3"#,
            r#".orderId startswith "A10" and .orderId matches "^A\\d+$""#,
            r#".tags contains "retry" and not (.status == "PAID")"#,
            r#".partition == 2 and .offset == 42 and .key == "order-1001""#,
        ] {
            let f = CompiledKafkaFilter::compile(&KafkaScanFilter { expr: Some(expr.into()), ..Default::default() })
                .unwrap_or_else(|e| panic!("failed to compile {expr}: {e}"));
            assert!(f.apply(&rec, &mut skipped).is_some(), "expected match for: {expr}");
        }

        let f_no = CompiledKafkaFilter::compile(&KafkaScanFilter {
            expr: Some(r#".amount > 500 or .status == "PAID""#.into()),
            ..Default::default()
        })
        .unwrap();
        assert!(f_no.apply(&rec, &mut skipped).is_none());

        assert!(CompiledKafkaFilter::compile(&KafkaScanFilter {
            expr: Some(".amount >".into()),
            ..Default::default()
        })
        .is_err());
    }

    #[test]
    fn truncates_large_payload_display_to_64k() {
        let big = vec![b'a'; MAX_FULL_DISPLAY_VALUE_BYTES + 500];
        let rec = RawKafkaRecord {
            partition: 0,
            offset: 1,
            timestamp: 100,
            key: None,
            value: Some(big),
            raw_value_size: MAX_FULL_DISPLAY_VALUE_BYTES + 500,
            raw_value_truncated: false,
            headers: vec![],
        };
        let f = CompiledKafkaFilter::compile(&KafkaScanFilter::default()).unwrap();
        let mut skipped = 0;
        let msg = f.apply(&rec, &mut skipped).unwrap();
        assert!(msg.value_truncated);
        assert_eq!(msg.payload_text.unwrap().len(), TRUNCATED_DISPLAY_VALUE_BYTES);
    }
}

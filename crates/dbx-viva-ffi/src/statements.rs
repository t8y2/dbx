//! Where the statements of a script are, for the editor that runs one of them.
//!
//! `dbx-core` splits a script at its delimiters. The web client also starts a
//! statement at a line that opens with a statement keyword, so that one without a
//! semicolon does not swallow the next (`sqlStatementRanges.ts`). Both clients have
//! to agree on this: it decides what is sent to the server.

use dbx_core::models::connection::DatabaseType;
use dbx_core::sql::statement_ranges_for_database;
use serde::Serialize;

/// Byte offsets of a statement. `end` leaves the delimiter out and `delimited`
/// includes it.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct StatementRange {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) delimited: usize,
}

pub(crate) fn statement_ranges(sql: &str, database_type: DatabaseType) -> Vec<StatementRange> {
    let mut ranges = Vec::new();
    for hard in statement_ranges_for_database(sql, database_type) {
        let tokens = tokens(&sql[hard.start..hard.end], hard.start, database_type);
        for part in split_at_statement_keywords(&tokens) {
            let (Some(first), Some(last)) = (part.first(), part.last()) else { continue };
            ranges.push(StatementRange {
                start: first.start,
                end: last.end,
                delimited: delimiter_end(sql, last.end).unwrap_or(last.end),
            });
        }
    }
    ranges
}

/// The end of the semicolon that closes a statement, on its line or the next one.
fn delimiter_end(sql: &str, end: usize) -> Option<usize> {
    let rest = &sql[end..];
    let gap = rest.len() - rest.trim_start().len();
    (rest[gap..].starts_with(';') && rest[..gap].matches('\n').count() <= 1).then_some(end + gap + 1)
}

/// A piece of code, which is anything but space and comments.
struct Token<'a> {
    start: usize,
    end: usize,
    /// The word in the case it was written, or empty for another piece.
    word: &'a str,
    /// Outside of parentheses.
    top_level: bool,
    opens_line: bool,
    parenthesis: bool,
}

impl Token<'_> {
    fn is(&self, words: &[&str]) -> bool {
        self.top_level && words.iter().any(|word| self.word.eq_ignore_ascii_case(word))
    }
}

fn tokens(sql: &str, base: usize, database_type: DatabaseType) -> Vec<Token<'_>> {
    let backslash = matches!(database_type, DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks);
    let brackets = matches!(database_type, DatabaseType::SqlServer | DatabaseType::Sqlite);
    let nested_comments =
        matches!(database_type, DatabaseType::Postgres | DatabaseType::OpenGauss | DatabaseType::SqlServer);
    let mut tokens = Vec::new();
    let (mut at, mut depth, mut opens_line) = (0, 0usize, true);
    while let Some(ch) = sql[at..].chars().next() {
        let rest = &sql[at..];
        if ch.is_whitespace() {
            opens_line |= ch == '\n';
            at += ch.len_utf8();
            continue;
        }
        if rest.starts_with("--") || (ch == '#' && backslash) {
            at += rest.find('\n').unwrap_or(rest.len());
            continue;
        }
        if rest.starts_with("/*") {
            at += comment_length(rest, nested_comments);
            continue;
        }
        let word_length = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).unwrap_or(rest.len());
        let is_word = ch.is_alphabetic() || ch == '_';
        let length = match ch {
            _ if is_word => word_length,
            '\'' => quoted_length(rest, '\'', backslash || sql[..at].ends_with(['e', 'E'])),
            '"' | '`' => quoted_length(rest, ch, false),
            '[' if brackets => quoted_length(rest, ']', false),
            '$' => dollar_quoted_length(rest).unwrap_or(1),
            _ => ch.len_utf8(),
        };
        if ch == ')' {
            depth = depth.saturating_sub(1);
        }
        let word = if is_word { &rest[..length] } else { "" };
        let (start, end) = (base + at, base + at + length);
        tokens.push(Token { start, end, word, top_level: depth == 0, opens_line, parenthesis: ch == '(' });
        if ch == '(' {
            depth += 1;
        }
        opens_line = false;
        at += length;
    }
    tokens
}

fn comment_length(sql: &str, nested: bool) -> usize {
    let (mut at, mut depth) = (2, 1);
    while at < sql.len() {
        if sql.as_bytes()[at..].starts_with(b"*/") {
            depth -= 1;
            at += 2;
            if depth == 0 {
                return at;
            }
        } else if nested && sql.as_bytes()[at..].starts_with(b"/*") {
            depth += 1;
            at += 2;
        } else {
            at += 1;
        }
    }
    sql.len()
}

/// The length of the quoted text at the start of `sql`. A doubled quote and, where
/// the literal has escapes, a backslash keep it open.
fn quoted_length(sql: &str, close: char, backslash: bool) -> usize {
    let mut chars = sql.char_indices().skip(1).peekable();
    while let Some((at, ch)) = chars.next() {
        if ch == '\\' && backslash {
            chars.next();
        } else if ch == close && chars.next_if(|(_, next)| *next == close).is_none() {
            return at + ch.len_utf8();
        }
    }
    sql.len()
}

fn dollar_quoted_length(sql: &str) -> Option<usize> {
    let tag_length = sql[1..].find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))? + 2;
    let tag = sql.get(..tag_length).filter(|tag| tag.ends_with('$'))?;
    Some(sql[tag_length..].find(tag).map_or(sql.len(), |end| tag_length + end + tag_length))
}

const STATEMENTS: &[&str] = &[
    "SELECT", "WITH", "CREATE", "ALTER", "DROP", "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "TRUNCATE", "GRANT",
    "REVOKE", "COMMENT", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "USE", "SET", "CALL", "EXEC", "EXECUTE", "BEGIN",
    "COMMIT", "ROLLBACK", "DECLARE", "ANALYZE", "VACUUM", "PRAGMA", "REFRESH", "COPY", "DO", "LISTEN", "NOTIFY",
    "UNLISTEN", "ATTACH", "DETACH",
];
const EXPLAINED: &[&str] =
    &["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE", "CREATE", "ALTER", "DROP", "VALUES", "EXECUTE"];

/// Split one delimited statement at the lines that start another.
fn split_at_statement_keywords<'a, 'b>(tokens: &'b [Token<'a>]) -> Vec<&'b [Token<'a>]> {
    if has_procedural_body(tokens) {
        return vec![tokens];
    }
    let mut parts = Vec::new();
    let (mut start, mut verb) = (0, 0);
    for at in 1..tokens.len() {
        if !tokens[at].opens_line || !starts_statement(tokens, at) {
            continue;
        }
        match continuation(&tokens[start..at], &tokens[verb..at], &tokens[at]) {
            Continuation::Clause => {}
            Continuation::Body => verb = at,
            Continuation::None => {
                parts.push(&tokens[start..at]);
                (start, verb) = (at, at);
            }
        }
    }
    parts.push(&tokens[start..]);
    parts
}

fn starts_statement(tokens: &[Token], at: usize) -> bool {
    let next = tokens.get(at + 1);
    let called = next.is_some_and(|next| next.parenthesis);
    let token = &tokens[at];
    token.is(STATEMENTS)
        // A column may be called comment, and WITH ( is a table hint.
        && !(token.is(&["COMMENT"]) && !next.is_some_and(|next| next.is(&["ON"])))
        && !(token.is(&["REPLACE", "TRUNCATE", "WITH"]) && called)
}

enum Continuation {
    /// A clause of the statement that is open.
    Clause,
    /// The statement that EXPLAIN, WITH or INSERT introduced: its own clauses follow.
    Body,
    None,
}

/// What a line starting with `next` is to the statement before it. `statement` is all
/// of that one and `body` begins at the verb whose clauses are being read.
fn continuation(statement: &[Token], body: &[Token], next: &Token) -> Continuation {
    let verb = &body[0];
    let last = &statement[statement.len() - 1];
    let has = |words: &[&str]| statement.iter().any(|token| token.is(words));
    let sets = &["UNION", "INTERSECT", "EXCEPT", "MINUS"];
    let before_last = statement.len().checked_sub(2).map(|at| &statement[at]);
    let combines = last.is(sets) || (last.is(&["ALL", "DISTINCT"]) && before_last.is_some_and(|token| token.is(sets)));
    if next.is(&["SELECT", "WITH"]) && combines {
        return Continuation::Clause;
    }
    let introduces = if verb.is(&["EXPLAIN"]) {
        next.is(EXPLAINED) && !body[1..].iter().any(|token| token.is(EXPLAINED))
    } else if verb.is(&["WITH"]) {
        let main = &["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE"];
        next.is(main) && !body[1..].iter().any(|token| token.is(main))
    } else {
        verb.is(&["INSERT"]) && next.is(&["SELECT", "WITH"])
    };
    if introduces {
        return Continuation::Body;
    }
    let conflict = statement.iter().rposition(|token| token.is(&["CONFLICT", "DUPLICATE"]));
    let action = conflict.map(|at| &statement[at + 1..]).unwrap_or_default();
    let acted = |words: &[&str]| action.iter().any(|token| token.is(words));
    let clause = (verb.is(&["CREATE"]) && next.is(&["SELECT", "WITH", "BEGIN", "DECLARE"]))
        || (has(&["UPDATE"]) && next.is(&["SET"]) && (verb.is(&["UPDATE", "EXPLAIN", "WITH"]) || last.is(&["UPDATE"])))
        || (has(&["MERGE"]) && last.is(&["THEN"]) && next.is(&["INSERT", "UPDATE", "DELETE"]))
        || (verb.is(&["ALTER"]) && next.is(&["ALTER", "COMMENT", "DROP", "SET"]))
        || (conflict.is_some()
            && ((next.is(&["DO"]) && !acted(&["DO"]))
                || (next.is(&["UPDATE"]) && last.is(&["DO", "KEY"]))
                || (next.is(&["SET"]) && !acted(&["SET"]))));
    if clause { Continuation::Clause } else { Continuation::None }
}

/// The body of a routine or a block has statements that are not run on their own.
fn has_procedural_body(tokens: &[Token]) -> bool {
    let Some(first) = tokens.first() else { return true };
    let routine = &["FUNCTION", "PROCEDURE", "TRIGGER", "PACKAGE", "EVENT"];
    (first.is(&["CREATE", "ALTER"]) && tokens.iter().take(8).any(|token| token.is(routine)))
        || (first.is(&["BEGIN", "DECLARE", "IF", "WHILE"]) && tokens.iter().any(|token| token.is(&["END"])))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each statement of `sql` with its delimiter, as the web client frames it.
    fn split(sql: &str) -> Vec<&str> {
        statement_ranges(sql, DatabaseType::Postgres).iter().map(|range| &sql[range.start..range.delimited]).collect()
    }

    #[test]
    fn comments_and_blank_lines_are_not_part_of_a_statement() {
        assert_eq!(split("/* a */\nSELECT 1; -- tail\n-- more\nSELECT 2;"), ["SELECT 1;", "SELECT 2;"]);
        assert_eq!(split("SELECT 'a;b'\n  , \";\" ; ;\n\n;\nSELECT 2"), ["SELECT 'a;b'\n  , \";\" ;", "SELECT 2"]);
        assert_eq!(split("-- only a comment"), [""; 0]);
        assert_eq!(split("SELECT 中文 FROM 表;\n\n\nSELECT '国' ;"), ["SELECT 中文 FROM 表;", "SELECT '国' ;"]);
    }

    #[test]
    fn a_line_that_opens_with_a_statement_keyword_starts_a_statement() {
        assert_eq!(
            split("SELECT 1\nSELECT 2\n\nUPDATE t\nSET a = 1\nWHERE b = 2"),
            ["SELECT 1", "SELECT 2", "UPDATE t\nSET a = 1\nWHERE b = 2"]
        );
        assert_eq!(
            split("GRANT SELECT ON a TO b\nCOMMENT ON TABLE a IS 'x'"),
            ["GRANT SELECT ON a TO b", "COMMENT ON TABLE a IS 'x'"]
        );
        let subquery = "SELECT\n  comment,\n  name\nFROM t\nWHERE a IN (\nSELECT 1\n)";
        assert_eq!(split(&format!("{subquery}\n\nSELECT 9")), [subquery, "SELECT 9"]);
    }

    #[test]
    fn clauses_that_open_with_a_statement_keyword_stay_in_their_statement() {
        for sql in [
            "WITH a AS (\n  SELECT 1\n)\nSELECT * FROM a\nUNION ALL\nSELECT 2;",
            "INSERT INTO t (a)\nSELECT 1\nFROM b;",
            "INSERT INTO t VALUES (1)\nON CONFLICT (a)\nDO UPDATE\nSET a = 2;",
            "INSERT INTO t VALUES (1)\nON CONFLICT (a) DO\nUPDATE SET a = 2",
            "CREATE VIEW v AS\nSELECT 1;",
            "EXPLAIN\nSELECT 2;",
            "EXPLAIN (ANALYZE, BUFFERS)\nSELECT 3;",
            "ALTER TABLE t\nADD COLUMN a int,\nDROP COLUMN b;",
            "MERGE INTO a USING b ON a.id=b.id\nWHEN MATCHED THEN\nUPDATE SET x = 1\nWHEN NOT MATCHED THEN\nINSERT VALUES (1);",
            "CREATE FUNCTION f() RETURNS int AS $$\nBEGIN\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;",
            "WITH x AS (SELECT 1)\nUPDATE t\nSET a = 1",
        ] {
            assert_eq!(split(sql), [sql]);
        }
    }
}

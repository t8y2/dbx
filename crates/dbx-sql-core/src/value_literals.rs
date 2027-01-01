mod clickhouse;

pub use clickhouse::{format_clickhouse_nested_sql_literal, ClickHouseMapSyntax};

pub fn format_pg_array_sql_literal(arr: &[serde_json::Value]) -> String {
    if arr.is_empty() {
        return "'{}'".to_string();
    }
    let inner = format_pg_array_text(arr);
    // The array text already carries its own backslash escapes, so doubling
    // them is only valid inside an escape string constant (E'...'); a plain
    // '...' literal keeps backslashes verbatim under the default
    // standard_conforming_strings = on.
    quote_postgres_string_literal(&inner)
}

pub fn format_pg_array_text(arr: &[serde_json::Value]) -> String {
    let elements: Vec<String> = arr.iter().map(format_pg_array_element).collect();
    format!("{{{}}}", elements.join(","))
}

pub fn format_pg_array_element(val: &serde_json::Value) -> String {
    match val {
        serde_json::Value::Null => "NULL".to_string(),
        serde_json::Value::Array(arr) => {
            if arr.is_empty() {
                return "{}".to_string();
            }
            let elements: Vec<String> = arr.iter().map(format_pg_array_element).collect();
            format!("{{{}}}", elements.join(","))
        }
        serde_json::Value::String(s) => {
            let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{}\"", escaped)
        }
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        serde_json::Value::Object(o) => {
            let json = serde_json::to_string(o).unwrap_or_default();
            let escaped = json.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{}\"", escaped)
        }
    }
}

pub fn format_ch_array_sql_literal(arr: &[serde_json::Value]) -> String {
    if arr.is_empty() {
        return "[]".to_string();
    }
    let elements: Vec<String> = arr.iter().map(format_ch_array_element).collect();
    format!("[{}]", elements.join(","))
}

pub fn format_ch_array_element(val: &serde_json::Value) -> String {
    match val {
        serde_json::Value::Null => "NULL".to_string(),
        serde_json::Value::Array(arr) => {
            if arr.is_empty() {
                return "[]".to_string();
            }
            let elements: Vec<String> = arr.iter().map(format_ch_array_element).collect();
            format!("[{}]", elements.join(","))
        }
        serde_json::Value::String(s) => {
            let escaped = s.replace('\\', "\\\\").replace('\'', "''");
            format!("'{}'", escaped)
        }
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        serde_json::Value::Object(o) => {
            let json = serde_json::to_string(o).unwrap_or_default();
            format!("'{}'", json.replace('\\', "\\\\").replace('\'', "''"))
        }
    }
}

pub fn quote_postgres_string_literal(value: &str) -> String {
    if !value.contains('\\') && !value.chars().any(|character| character.is_ascii_control()) {
        return quote_string_literal(value);
    }

    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\x08' => escaped.push_str("\\b"),
            '\x0c' => escaped.push_str("\\f"),
            '\'' => escaped.push_str("''"),
            character if character.is_ascii_control() => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                let byte = character as u8;
                escaped.push_str("\\x");
                escaped.push(HEX[(byte >> 4) as usize] as char);
                escaped.push(HEX[(byte & 0x0F) as usize] as char);
            }
            character => escaped.push(character),
        }
    }

    // Escape string constants keep control characters out of the physical
    // script and remain correct regardless of standard_conforming_strings.
    format!("E'{escaped}'")
}

pub fn is_postgres_vector_type(column_type: Option<&str>) -> bool {
    column_type
        .map(|column_type| {
            let normalized = column_type.trim().trim_matches('"').to_ascii_lowercase();
            if normalized.trim_end().ends_with("[]") {
                return false;
            }
            let base = normalized.split(['(', ' ', '\t', '\n']).next().unwrap_or("").trim_matches('"');
            matches!(base, "vector" | "halfvec") || base.ends_with(".vector") || base.ends_with(".halfvec")
        })
        .unwrap_or(false)
}

pub fn format_postgres_vector_sql_literal(value: &serde_json::Value) -> String {
    if value.is_null() {
        return "NULL".to_string();
    }
    let text = match value {
        // pgvector vector/halfvec are scalar extension types whose importable
        // literal grammar uses square brackets, unlike PostgreSQL arrays.
        serde_json::Value::Array(arr) => {
            let elements = arr.iter().map(format_postgres_vector_element).collect::<Vec<_>>();
            format!("[{}]", elements.join(","))
        }
        serde_json::Value::String(text) => text.to_string(),
        _ => value.to_string(),
    };
    quote_postgres_string_literal(&text)
}

pub fn format_postgres_vector_element(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.trim().to_string(),
        serde_json::Value::Number(number) => number.to_string(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Null => "NULL".to_string(),
        _ => value.to_string(),
    }
}

/// Strips the prefix of a DBX PostgreSQL binary value. The binary protocol is decoded into
/// `0x…`, while the text protocol hands back PostgreSQL's own `\x…` form. `None` for anything
/// else, so the escape format and ordinary text keep their previous handling.
pub fn strip_postgres_bytea_hex_prefix(value: &str) -> Option<&str> {
    value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")).or_else(|| value.strip_prefix(r"\x"))
}

/// Whether a prefix-stripped payload is a complete hex string: an even number of hex digits.
pub fn is_postgres_bytea_hex_payload(hex: &str) -> bool {
    hex.len().is_multiple_of(2) && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn quote_string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Whether `value` is one complete SQL single-quoted literal, escapes included
/// (`'a'`, `''`, `'it''s'`). A value that only starts with a quote — `'`,
/// `'abc` — is not complete: emitting it verbatim would leave a literal open and
/// swallow whatever follows in the statement.
pub fn is_complete_string_literal(value: &str) -> bool {
    let Some(inner) = value.strip_prefix('\'').and_then(|rest| rest.strip_suffix('\'')) else {
        return false;
    };
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\'' && chars.next() != Some('\'') {
            return false;
        }
    }
    true
}

/// Renders a metadata-reported string default that may already be a literal.
///
/// Complete literals pass through unchanged. A value that starts with a quote
/// but never closes it is a metadata artifact: the unterminated quote is
/// dropped and the payload is re-quoted. An empty-string default whose closing
/// quote was lost (`'`) therefore renders as `''` instead of an unterminated
/// literal that swallows the following column definition clauses (#16581).
pub fn recover_string_literal(value: &str) -> String {
    if is_complete_string_literal(value) {
        return value.to_string();
    }
    let payload = value.strip_prefix('\'').unwrap_or(value);
    quote_string_literal(payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn string_literal_quotes_normal_unicode_empty_and_apostrophe_values() {
        assert_eq!(quote_string_literal("hello"), "'hello'");
        assert_eq!(quote_string_literal("O'Reilly"), "'O''Reilly'");
        assert_eq!(quote_string_literal(""), "''");
        assert_eq!(quote_string_literal("中文注释"), "'中文注释'");
    }

    #[test]
    fn postgres_bytea_hex_prefix_covers_both_result_protocols() {
        fn payload(value: &str) -> Option<&str> {
            strip_postgres_bytea_hex_prefix(value).filter(|hex| is_postgres_bytea_hex_payload(hex))
        }
        assert_eq!(payload("0x48656c6c6f"), Some("48656c6c6f"));
        assert_eq!(payload("0X48656c6c6f"), Some("48656c6c6f"));
        assert_eq!(payload(r"\x48656c6c6f"), Some("48656c6c6f"));
        assert_eq!(payload(r"\x"), Some(""));
        assert_eq!(payload(r"\xabc"), None);
        assert_eq!(payload(r"\X48656c6c6f"), None);
        assert_eq!(payload("48656c6c6f"), None);
    }

    #[test]
    fn complete_literals_pass_through_but_unterminated_ones_are_recovered() {
        for complete in ["''", "'a'", "'it''s'", "''''"] {
            assert!(is_complete_string_literal(complete), "{complete}");
            assert_eq!(recover_string_literal(complete), complete);
        }
        for incomplete in ["'", "'abc", "abc'"] {
            assert!(!is_complete_string_literal(incomplete), "{incomplete}");
        }
        // An empty-string default whose closing quote was lost.
        assert_eq!(recover_string_literal("'"), "''");
        // A truncated non-empty literal keeps its payload.
        assert_eq!(recover_string_literal("'abc"), "'abc'");
        assert_eq!(recover_string_literal("'it's"), "'it''s'");
    }

    #[test]
    fn pg_array_literal_without_backslashes_stays_a_plain_string() {
        assert_eq!(format_pg_array_sql_literal(&[]), "'{}'");
        assert_eq!(format_pg_array_sql_literal(&[json!("a"), json!(null), json!(1)]), r#"'{"a",NULL,1}'"#);
        assert_eq!(format_pg_array_sql_literal(&[json!("it's")]), r#"'{"it''s"}'"#);
    }

    #[test]
    fn pg_array_literal_escapes_backslashes_inside_an_escape_string() {
        // PostgreSQL reads E'{"C:\\\\tmp"}' as the array text {"C:\\tmp"},
        // whose single element is C:\tmp.
        assert_eq!(format_pg_array_sql_literal(&[json!(r"C:\tmp")]), r#"E'{"C:\\\\tmp"}'"#);
        // A double quote is escaped as \" in the array text; without the E
        // prefix PostgreSQL keeps both backslashes, the first escapes the
        // second, and the quote then ends the element early.
        assert_eq!(format_pg_array_sql_literal(&[json!(r#"say "hi""#)]), r#"E'{"say \\"hi\\""}'"#);
    }
}

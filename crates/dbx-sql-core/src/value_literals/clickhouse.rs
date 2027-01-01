//! Literals of nested ClickHouse values.
//!
//! The driver returns a `Map` and a named `Tuple` as a JSON object, and a `Tuple` without names
//! as an array, so only the column type tells how to write them.

use serde_json::Value;

/// How to write a map. `{'k':1}` is fast in the VALUES of an INSERT and wrong anywhere else.
#[derive(Clone, Copy)]
pub enum ClickHouseMapSyntax {
    InsertValues,
    Expression,
}

/// The literal of an array, map or tuple for its column type. `None` when the type is none of
/// these, or the value has another shape.
pub fn format_clickhouse_nested_sql_literal(
    value: &Value,
    column_type: &str,
    maps: ClickHouseMapSyntax,
) -> Option<String> {
    let (name, _) = type_parts(column_type);
    if !matches!(name, "Array" | "Map" | "Tuple") || !(value.is_array() || value.is_object()) {
        return None;
    }
    literal(value, column_type, maps)
}

fn literal(value: &Value, column_type: &str, maps: ClickHouseMapSyntax) -> Option<String> {
    if value.is_null() {
        return Some("NULL".to_string());
    }
    let (name, arguments) = type_parts(column_type);
    match name {
        "Array" => {
            let values = value.as_array()?.iter().map(|value| literal(value, arguments, maps));
            Some(format!("[{}]", values.collect::<Option<Vec<_>>>()?.join(",")))
        }
        "Map" => {
            let [key_type, value_type] = split_arguments(arguments)[..] else { return None };
            let entries = value.as_object()?.iter().map(|(key, value)| {
                let separator = if matches!(maps, ClickHouseMapSyntax::InsertValues) { ':' } else { ',' };
                let key = scalar(&Value::String(key.clone()), key_type)?;
                Some(format!("{key}{separator}{}", literal(value, value_type, maps)?))
            });
            let entries = entries.collect::<Option<Vec<_>>>()?.join(",");
            Some(match maps {
                ClickHouseMapSyntax::InsertValues => format!("{{{entries}}}"),
                ClickHouseMapSyntax::Expression => format!("map({entries})"),
            })
        }
        "Tuple" => {
            let elements = split_arguments(arguments);
            let size = value.as_array().map(Vec::len).or_else(|| value.as_object().map(serde_json::Map::len))?;
            if size != elements.len() {
                return None;
            }
            let values = elements.iter().enumerate().map(|(index, element)| {
                let (name, element_type) = tuple_element(element);
                let value = if value.is_array() { value.get(index) } else { value.get(name.as_deref()?) };
                literal(value?, element_type, maps)
            });
            let values = values.collect::<Option<Vec<_>>>()?.join(",");
            // `(3)` is the number 3.
            Some(if size == 1 { format!("tuple({values})") } else { format!("({values})") })
        }
        _ => scalar(value, column_type),
    }
}

fn scalar(value: &Value, column_type: &str) -> Option<String> {
    let (name, _) = type_parts(column_type);
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Array(_) => return None,
        // A column of type JSON.
        Value::Object(_) => value.to_string(),
        other => return Some(other.to_string()),
    };
    let is_number = ["Int", "UInt", "Float", "Decimal"].iter().any(|prefix| name.starts_with(prefix))
        && text.parse::<f64>().is_ok();
    Some(if is_number || (name == "Bool" && matches!(text.as_str(), "true" | "false")) {
        text
    } else {
        string_literal(&text)
    })
}

/// Control characters would change the layout of a script, or end it early in some tools.
fn string_literal(text: &str) -> String {
    let mut literal = String::from("'");
    for character in text.chars() {
        match character {
            '\\' => literal.push_str("\\\\"),
            '\'' => literal.push_str("''"),
            '\0' => literal.push_str("\\0"),
            '\n' => literal.push_str("\\n"),
            '\r' => literal.push_str("\\r"),
            '\t' => literal.push_str("\\t"),
            '\x08' => literal.push_str("\\b"),
            '\x0c' => literal.push_str("\\f"),
            '\x1a' => literal.push_str("\\x1a"),
            _ => literal.push(character),
        }
    }
    literal.push('\'');
    literal
}

/// `Map(String, Int32)` as `Map` and `String, Int32`, without `Nullable` and `LowCardinality`.
fn type_parts(column_type: &str) -> (&str, &str) {
    let column_type = column_type.trim();
    let (name, arguments) = match column_type.strip_suffix(')').and_then(|text| text.split_once('(')) {
        Some((name, arguments)) => (name.trim(), arguments),
        None => (column_type, ""),
    };
    if matches!(name, "Nullable" | "LowCardinality") {
        type_parts(arguments)
    } else {
        (name, arguments)
    }
}

/// Splits at the commas outside of parentheses and quotes.
fn split_arguments(arguments: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    scan(arguments, |index, character| {
        if character == ',' {
            parts.push(arguments[start..index].trim());
            start = index + 1;
        }
        true
    });
    parts.push(arguments[start..].trim());
    parts
}

/// The name and the type of `a Int32`, `` `odd name` Int32 `` or `Int32`.
fn tuple_element(element: &str) -> (Option<String>, &str) {
    let mut space = None;
    scan(element, |index, character| {
        space = character.is_whitespace().then_some(index);
        space.is_none()
    });
    let Some(space) = space else { return (None, element) };
    let (name, column_type) = (&element[..space], element[space..].trim());
    let name = match name.strip_prefix('`').and_then(|name| name.strip_suffix('`')) {
        Some(quoted) => unescape(quoted),
        None => name.to_string(),
    };
    (Some(name), column_type)
}

fn unescape(quoted: &str) -> String {
    let mut text = String::with_capacity(quoted.len());
    let mut characters = quoted.chars();
    while let Some(character) = characters.next() {
        text.push(if character == '\\' { characters.next().unwrap_or(character) } else { character });
    }
    text
}

/// Calls `visit` for each character outside of parentheses and quotes, until it returns false.
fn scan(text: &str, mut visit: impl FnMut(usize, char) -> bool) {
    let mut depth = 0;
    let mut quote = None;
    let mut escaped = false;
    for (index, character) in text.char_indices() {
        if let Some(open) = quote {
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == open {
                quote = None;
            }
            continue;
        }
        match character {
            '\'' | '`' => quote = Some(character),
            '(' => depth += 1,
            ')' => depth -= 1,
            _ if depth == 0 && !visit(index, character) => return,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nested_values_follow_their_column_type() {
        for (column_type, value, expected) in [
            ("Map(String, Int32)", json!({"k": 1, "o'c\\x": 2}), r"{'k':1,'o''c\\x':2}"),
            ("Map(String, Int32)", json!({}), "{}"),
            ("Map(UInt8, Date)", json!({"1": "2026-01-02"}), "{1:'2026-01-02'}"),
            ("Tuple(a Int32, b String)", json!({"b": "x", "a": 1}), "(1,'x')"),
            ("Tuple(Int32, String)", json!([1, "x"]), "(1,'x')"),
            ("Tuple(Int32)", json!([3]), "tuple(3)"),
            ("Map(String, String)", json!({"a\n": "\0\u{1a}\t"}), r"{'a\n':'\0\x1a\t'}"),
            ("Tuple(`odd name` UUID, n Nullable(Int64))", json!({"odd name": "a0ee", "n": null}), "('a0ee',NULL)"),
            ("Tuple(e Enum8('a' = 1, 'b, c)' = 2), f Bool)", json!({"e": "b, c)", "f": true}), "('b, c)',true)"),
            (
                "Array(Map(String, UInt64))",
                json!([{"a": "18446744073709551615"}, {}]),
                "[{'a':18446744073709551615},{}]",
            ),
            (
                "Map(LowCardinality(String), Tuple(x Float64, y Array(Nullable(String))))",
                json!({"p": {"x": 1.5, "y": ["1", null]}}),
                "{'p':(1.5,['1',NULL])}",
            ),
            ("Array(Int64)", json!(["9223372036854775807"]), "[9223372036854775807]"),
            ("Array(String)", json!([]), "[]"),
        ] {
            assert_eq!(
                format_clickhouse_nested_sql_literal(&value, column_type, ClickHouseMapSyntax::InsertValues).as_deref(),
                Some(expected),
                "{column_type}"
            );
        }
    }

    #[test]
    fn maps_in_expressions_use_the_function() {
        let literal = |value, column_type| {
            format_clickhouse_nested_sql_literal(&value, column_type, ClickHouseMapSyntax::Expression).unwrap()
        };
        assert_eq!(literal(json!({"k": {"a": 1}}), "Map(String, Map(String, Int32))"), "map('k',map('a',1))");
        assert_eq!(literal(json!({}), "Map(String, Int32)"), "map()");
    }

    #[test]
    fn other_types_and_shapes_are_left_alone() {
        for (column_type, value) in [
            ("String", json!("{}")),
            ("JSON", json!({"a": 1})),
            ("Map(String, Int32)", json!("{'k':1}")),
            ("Tuple(a Int32, b String)", json!({"a": 1})),
            ("Tuple(a Int32)", json!({"b": 1})),
            ("text", json!([1])),
        ] {
            assert_eq!(
                format_clickhouse_nested_sql_literal(&value, column_type, ClickHouseMapSyntax::InsertValues),
                None,
                "{column_type}"
            );
        }
    }
}

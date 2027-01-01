//! What the structure of a table of SQL Server has of its own.

use dbx_core::db::ColumnInfo;
use dbx_core::table_structure_sql::{ColumnExtra, ColumnGenerated, ColumnIdentity};
use regex::Regex;

/// The types, in the order of the web client.
pub(crate) const TYPES: &[&str] = &[
    "bit",
    "tinyint",
    "smallint",
    "int",
    "integer",
    "bigint",
    "decimal",
    "numeric",
    "float",
    "real",
    "money",
    "smallmoney",
    "char",
    "nchar",
    "varchar",
    "nvarchar",
    "text",
    "ntext",
    "date",
    "time",
    "datetime",
    "datetime2",
    "smalldatetime",
    "datetimeoffset",
    "timestamp",
    "binary",
    "varbinary",
    "image",
    "uniqueidentifier",
    "xml",
    "sql_variant",
    "hierarchyid",
    "geography",
    "geometry",
];

/// The length a type starts with. One without this takes none.
pub(crate) fn starting_length(name: &str) -> Option<&'static str> {
    Some(match name {
        "bigint" | "bit" | "date" | "datetime" | "image" | "int" | "integer" | "money" | "ntext" | "real"
        | "smalldatetime" | "smallint" | "smallmoney" | "sql_variant" | "text" | "timestamp" | "tinyint"
        | "uniqueidentifier" | "xml" => return None,
        "decimal" | "numeric" => "10,0",
        "float" => "53",
        "char" | "nchar" | "binary" => "1",
        "varchar" | "nvarchar" | "varbinary" => "255",
        _ => "",
    })
}

/// Read what a column is filled with. The server puts a default into parentheses of its
/// own, which the editor leaves out and a change is told from.
pub(crate) fn read_column(column: &mut ColumnInfo) -> ColumnExtra {
    column.column_default = column.column_default.take().map(|default| without_parentheses(&default).to_string());
    if let Some(generated) = computed(column.extra.as_deref().unwrap_or_default()) {
        return ColumnExtra { generated: Some(generated), ..Default::default() };
    }
    let extra = column.extra.as_deref().unwrap_or_default().to_lowercase();
    let known =
        |text: &Option<String>| text.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(String::from);
    let (seed, increment, current) =
        (known(&column.identity_seed), known(&column.identity_increment), known(&column.identity_current));
    if !extra.contains("identity") && seed.is_none() && increment.is_none() && current.is_none() {
        return ColumnExtra::default();
    }
    let numbers = Regex::new(r"identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)").expect("the pattern is constant");
    let found = numbers.captures(&extra);
    let number = |text: Option<String>, group: usize| {
        text.or_else(|| found.as_ref().map(|found| found[group].to_string())).and_then(|text| text.parse().ok())
    };
    let identity = ColumnIdentity {
        generation: None,
        seed: number(seed, 1),
        increment: number(increment, 2),
        current_value: current,
    };
    ColumnExtra { auto_increment: Some(true), identity: Some(identity), ..Default::default() }
}

/// The expression of a computed column: `computed AS ([qty]*[price]) PERSISTED`.
fn computed(extra: &str) -> Option<ColumnGenerated> {
    let extra = extra.trim();
    let rest = strip_word(extra, "computed").unwrap_or(extra);
    let rest = strip_word(rest, "as")?;
    let end = closing(rest)?;
    let expression = rest[1..end].trim();
    let expression = match closing(expression) {
        Some(last) if last == expression.len() - 1 => expression[1..last].trim(),
        _ => expression,
    };
    let stored = rest[end + 1..].trim().to_uppercase();
    let storage = if stored.starts_with("PERSISTED") || stored.starts_with("STORED") { "PERSISTED" } else { "VIRTUAL" };
    (!expression.is_empty()).then(|| ColumnGenerated { expression: expression.into(), storage: Some(storage.into()) })
}

fn strip_word<'a>(text: &'a str, word: &str) -> Option<&'a str> {
    let (head, rest) = text.split_at_checked(word.len())?;
    (head.eq_ignore_ascii_case(word) && rest.starts_with([' ', '('])).then(|| rest.trim_start())
}

/// Where the parenthesis ends that a text begins with.
fn closing(text: &str) -> Option<usize> {
    if !text.starts_with('(') {
        return None;
    }
    let (mut depth, mut inside) = (0, None);
    for (at, sign) in text.char_indices() {
        // A quote that is written twice ends the text and begins it again.
        match (inside, sign) {
            (Some(end), _) if sign == end => inside = None,
            (Some(_), _) => {}
            (None, '\'' | '"') => inside = Some(sign),
            (None, '[') => inside = Some(']'),
            (None, '(') => depth += 1,
            (None, ')') => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return Some(at);
        }
    }
    None
}

fn without_parentheses(default: &str) -> &str {
    let mut default = default.trim();
    while closing(default).is_some_and(|end| end == default.len() - 1) {
        default = default[1..default.len() - 1].trim();
    }
    default
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(default: Option<&str>, extra: Option<&str>) -> ColumnInfo {
        serde_json::from_value(serde_json::json!({
            "name": "a", "data_type": "int", "is_nullable": true, "column_default": default, "is_primary_key": false,
            "extra": extra, "comment": null, "numeric_precision": null, "numeric_scale": null, "character_maximum_length": null,
        }))
        .unwrap()
    }

    #[test]
    fn a_default_is_shown_without_the_parentheses_of_the_server() {
        for (stored, shown) in [
            ("((0))", "0"),
            ("(sysdatetime())", "sysdatetime()"),
            ("('a)')", "'a)'"),
            ("(N'it''s (')", "N'it''s ('"),
            ("((1)+(2))", "(1)+(2)"),
            ("([a)]+1)", "[a)]+1"),
            ("(1)+(2)", "(1)+(2)"),
        ] {
            assert_eq!(without_parentheses(stored), shown);
        }
    }

    #[test]
    fn a_column_is_computed_or_counts() {
        let extra = |text: &str| read_column(&mut column(None, Some(text)));
        for (text, expression, storage) in [
            ("computed AS ([amount]*(0.13)) PERSISTED", "[amount]*(0.13)", "PERSISTED"),
            ("AS (([qty]*[price]))", "[qty]*[price]", "VIRTUAL"),
        ] {
            let generated = extra(text).generated.unwrap();
            assert_eq!((generated.expression.as_str(), generated.storage.as_deref()), (expression, Some(storage)));
        }
        let identity = extra("IDENTITY(100, 5)").identity.unwrap();
        assert_eq!((identity.seed, identity.increment), (Some(100), Some(5)));
        assert_eq!(extra("computed").generated, None);
        assert_eq!(read_column(&mut column(None, None)), ColumnExtra::default());
    }
}

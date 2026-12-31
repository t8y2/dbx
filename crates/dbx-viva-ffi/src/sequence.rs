//! The properties of a PostgreSQL sequence and the statement that changes them.
//!
//! It follows `postgresSequence.ts`. Change both sides together.

use dbx_core::db::QueryResult;
use dbx_core::models::connection::DatabaseType;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Session, Target};
use crate::tree::ObjectRequest;

/// What ALTER SEQUENCE changes, as the user types it.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Properties {
    start: String,
    min: String,
    max: String,
    increment: String,
    cache: String,
    cycle: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sequence {
    /// Tells a sequence from another that took its name.
    oid: String,
    data_type: String,
    #[serde(flatten)]
    properties: Properties,
    can_alter: bool,
    /// The stored value, which can be past what sessions were given when it is cached.
    last_value: Option<String>,
    called: bool,
    /// Why there is no last value, when the server said more than that it is not allowed.
    state_failure: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SequenceChange {
    #[serde(flatten)]
    object: ObjectRequest,
    data_type: String,
    before: Properties,
    after: Properties,
    /// Where to start again, when that was asked for.
    #[serde(default)]
    restart: Option<String>,
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// An E string does not depend on `standard_conforming_strings`.
fn literal(text: &str) -> String {
    format!("E'{}'", text.replace('\\', "\\\\").replace('\'', "''"))
}

fn qualified(object: &ObjectRequest) -> String {
    format!("{}.{}", identifier(object.target.schema.as_deref().unwrap_or("public")), identifier(&object.name))
}

fn text(result: &QueryResult, column: usize) -> String {
    match result.rows.first().and_then(|row| row.get(column)) {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(value) => value.to_string(),
    }
}

fn is_true(result: &QueryResult, column: usize) -> bool {
    matches!(text(result, column).as_str(), "true" | "t")
}

impl Session {
    pub(crate) fn sequence(&self, object: ObjectRequest) -> Result<Sequence, String> {
        let target = |object: &ObjectRequest| Target { schema: None, ..object.target.clone() };
        if self.connection(&object.target.connection_id)?.db_type != DatabaseType::Postgres {
            return Err("This editor supports PostgreSQL sequences only.".into());
        }
        let version =
            self.rows(target(&object), "SELECT pg_catalog.current_setting('server_version_num')::text".into())?;
        if text(&version, 0).parse::<u32>().unwrap_or_default() < 100_000 {
            return Err("Sequence properties require PostgreSQL 10 or later.".into());
        }
        let rows = self.rows(
            target(&object),
            format!(
                "SELECT c.oid::text, pg_catalog.format_type(s.seqtypid, NULL), s.seqstart::text, s.seqmin::text,
       s.seqmax::text, s.seqincrement::text, s.seqcache::text, s.seqcycle,
       (pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.pg_has_role(c.relowner, 'USAGE')),
       (pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_sequence_privilege(c.oid, 'SELECT'))
FROM pg_catalog.pg_sequence s
JOIN pg_catalog.pg_class c ON c.oid = s.seqrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'S' AND n.nspname = {} AND c.relname = {}",
                literal(object.target.schema.as_deref().unwrap_or("public")),
                literal(&object.name)
            ),
        )?;
        if rows.rows.is_empty() {
            return Err("The sequence no longer exists or is not visible.".into());
        }
        let mut sequence = Sequence {
            oid: text(&rows, 0),
            data_type: text(&rows, 1),
            properties: Properties {
                start: text(&rows, 2),
                min: text(&rows, 3),
                max: text(&rows, 4),
                increment: text(&rows, 5),
                cache: text(&rows, 6),
                cycle: is_true(&rows, 7),
            },
            can_alter: is_true(&rows, 8),
            last_value: None,
            called: false,
            state_failure: String::new(),
        };
        if is_true(&rows, 9) {
            // Unlike nextval, setval and currval, reading the relation changes nothing.
            let sql = format!("SELECT last_value::text, is_called FROM {}", qualified(&object));
            match self.rows(target(&object), sql) {
                Ok(state) => {
                    sequence.last_value = Some(text(&state, 0));
                    sequence.called = is_true(&state, 1);
                }
                Err(error) => sequence.state_failure = error,
            }
        }
        Ok(sequence)
    }

    /// The statement for what was changed, or an empty one.
    pub(crate) fn alter_sequence(&self, change: SequenceChange) -> Result<String, String> {
        let clauses = change.clauses()?;
        if clauses.is_empty() {
            return Ok(String::new());
        }
        Ok(format!("ALTER SEQUENCE {}\n  {};", qualified(&change.object), clauses.join("\n  ")))
    }
}

/// The numbers of the properties: start, min, max, increment and cache.
fn numbers(properties: &Properties, data_type: &str) -> Result<[i64; 5], String> {
    let start = whole(&properties.start)?;
    let (min, max) = (whole(&properties.min)?, whole(&properties.max)?);
    let (increment, cache) = (whole(&properties.increment)?, whole(&properties.cache)?);
    let (least, most) = match data_type {
        "smallint" => (i16::MIN.into(), i16::MAX.into()),
        "integer" => (i32::MIN.into(), i32::MAX.into()),
        "bigint" => (i64::MIN, i64::MAX),
        _ => return Err("The sequence data type is not supported.".into()),
    };
    if [min, max, start].iter().any(|value| !(least..=most).contains(value)) {
        return Err(OUT_OF_RANGE.into());
    }
    if min >= max {
        return Err("Minimum value must be less than maximum value.".into());
    }
    if !(min..=max).contains(&start) {
        return Err("Start value must be within the minimum and maximum values.".into());
    }
    if increment == 0 {
        return Err("Increment must not be zero.".into());
    }
    if cache < 1 {
        return Err("Cache size must be a positive integer.".into());
    }
    Ok([start, min, max, increment, cache])
}

const OUT_OF_RANGE: &str = "A value exceeds the supported integer range for this sequence.";

fn whole(text: &str) -> Result<i64, String> {
    let text = text.trim();
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("Enter whole numbers without decimal points or exponents.".into());
    }
    text.parse().map_err(|_| OUT_OF_RANGE.into())
}

impl SequenceChange {
    fn clauses(&self) -> Result<Vec<String>, String> {
        let [start, min, max, increment, cache] = numbers(&self.after, &self.data_type)?;
        let before = numbers(&self.before, &self.data_type)?;
        let mut clauses: Vec<String> = [
            ("INCREMENT BY", before[3], increment),
            ("MINVALUE", before[1], min),
            ("MAXVALUE", before[2], max),
            ("START WITH", before[0], start),
            ("CACHE", before[4], cache),
        ]
        .into_iter()
        .filter(|(_, before, after)| before != after)
        .map(|(clause, _, after)| format!("{clause} {after}"))
        .collect();
        if self.before.cycle != self.after.cycle {
            clauses.push(if self.after.cycle { "CYCLE" } else { "NO CYCLE" }.into());
        }
        if let Some(restart) = &self.restart {
            let outside = "Enter a restart value within the minimum and maximum values.";
            if restart.trim().is_empty() {
                return Err(outside.into());
            }
            let restart = whole(restart)?;
            if !(min..=max).contains(&restart) {
                return Err(outside.into());
            }
            clauses.push(format!("RESTART WITH {restart}"));
        }
        Ok(clauses)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(edit: impl FnOnce(&mut SequenceChange)) -> Result<Vec<String>, String> {
        let before = Properties {
            start: "1".into(),
            min: "1".into(),
            max: "100".into(),
            increment: "1".into(),
            cache: "1".into(),
            cycle: false,
        };
        let object = serde_json::from_value(serde_json::json!({ "connectionId": "c", "name": "s" })).unwrap();
        let mut change =
            SequenceChange { object, data_type: "smallint".into(), after: before.clone(), before, restart: None };
        edit(&mut change);
        change.clauses()
    }

    #[test]
    fn only_changes_are_written() {
        assert_eq!(change(|_| ()), Ok(vec![]));
        assert_eq!(change(|c| c.after.start = " +01 ".into()), Ok(vec![]));
        let clauses = change(|c| {
            c.after.max = "200".into();
            c.after.cycle = true;
            c.restart = Some("150".into());
        });
        assert_eq!(clauses.unwrap(), ["MAXVALUE 200", "CYCLE", "RESTART WITH 150"]);
    }

    #[test]
    fn values_the_server_would_refuse_are_told() {
        let refused = |edit: fn(&mut SequenceChange)| change(edit).unwrap_err();
        assert_eq!(refused(|c| c.after.max = "40000".into()), OUT_OF_RANGE);
        assert_eq!(refused(|c| c.after.max = "99999999999999999999".into()), OUT_OF_RANGE);
        assert!(refused(|c| c.after.start = "1.5".into()).starts_with("Enter whole numbers"));
        assert!(refused(|c| c.after.min = "100".into()).starts_with("Minimum value"));
        assert!(refused(|c| c.after.start = "0".into()).starts_with("Start value"));
        assert!(refused(|c| c.after.increment = "0".into()).starts_with("Increment"));
        assert!(refused(|c| c.after.cache = "0".into()).starts_with("Cache size"));
        assert!(refused(|c| c.restart = Some("101".into())).starts_with("Enter a restart value"));
        assert!(refused(|c| c.restart = Some(" ".into())).starts_with("Enter a restart value"));
    }
}

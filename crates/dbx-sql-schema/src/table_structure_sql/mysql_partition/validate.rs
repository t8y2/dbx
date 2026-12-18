use super::{
    id, Atom, Definition, Method, MysqlTableCharsetChange, PartitionDependencies, Strategy, TableStructureSqlOptions,
};
use crate::types::mysql_partition::{PartitionColumn, UniqueKey};
use std::collections::HashSet;

pub(super) fn integer(text: &str) -> Result<i128, String> {
    let number = text.parse::<i128>().map_err(|_| "Invalid MySQL partition integer")?;
    if !(i64::MIN as i128..=u64::MAX as i128).contains(&number) || number.to_string() != text {
        return Err("Expected a canonical 64-bit MySQL partition integer".into());
    }
    Ok(number)
}

pub(super) fn new_dependencies(
    options: &TableStructureSqlOptions,
    charset: Option<&MysqlTableCharsetChange>,
) -> Result<PartitionDependencies, String> {
    let mut deps = PartitionDependencies {
        has_foreign_keys: options.foreign_keys.iter().any(|f| !f.marked_for_drop),
        ..Default::default()
    };
    let mut primary = Vec::new();
    let mut names = HashSet::new();
    for c in options.columns.iter().filter(|c| !c.marked_for_drop) {
        id(&c.name)?;
        if !names.insert(c.name.to_lowercase()) {
            return Err("Duplicate column in MySQL partitioned table".into());
        }
        if c.is_primary_key {
            primary.push(c.name.clone());
        }
        deps.columns.push(PartitionColumn {
            name: c.name.clone(),
            data_type: c.data_type.clone(),
            nullable: c.is_nullable && !c.is_primary_key,
            collation: if c.collation.is_empty() {
                charset.and_then(|s| s.collation.clone())
            } else {
                Some(c.collation.clone())
            },
        });
    }
    if !primary.is_empty() {
        deps.unique_keys.push(UniqueKey { name: "PRIMARY".into(), columns: primary, partial: false });
    }
    let mut index_names = HashSet::new();
    for index in options.indexes.iter().filter(|i| !i.marked_for_drop) {
        if index.is_primary {
            if !deps.unique_keys.iter().any(|k| k.name == "PRIMARY" && k.columns == index.columns) {
                return Err("Primary index does not match the MySQL column draft".into());
            }
            continue;
        }
        id(&index.name)?;
        if index.name.trim() != index.name
            || index.name.eq_ignore_ascii_case("PRIMARY")
            || !index_names.insert(index.name.to_lowercase())
            || !matches!(super::super::indexes::normalized_index_type(index).as_str(), "" | "BTREE")
            || !index.filter.is_empty()
            || index.concurrently
            || !index.included_columns.is_empty()
            || index.columns.iter().any(|name| {
                name.trim() != name || (name.starts_with("((") && name.ends_with("))")) || column(&deps, name).is_err()
            })
        {
            return Err("Partitioned CREATE requires plain-column InnoDB indexes".into());
        }
        if index.is_unique {
            deps.unique_keys.push(UniqueKey {
                name: index.name.clone(),
                columns: index.columns.clone(),
                partial: false,
            });
        }
    }
    Ok(deps)
}

fn column<'a>(deps: &'a PartitionDependencies, name: &str) -> Result<&'a PartitionColumn, String> {
    deps.columns
        .iter()
        .find(|c| c.name.eq_ignore_ascii_case(name))
        .ok_or_else(|| format!("Unknown MySQL partition column: {name}"))
}

fn base(c: &PartitionColumn) -> String {
    c.data_type.split(['(', ' ']).next().unwrap_or_default().to_ascii_lowercase()
}
fn bits(ty: &str) -> Option<u32> {
    match ty {
        "tinyint" => Some(8),
        "smallint" => Some(16),
        "mediumint" => Some(24),
        "int" | "integer" => Some(32),
        "bigint" => Some(64),
        _ => None,
    }
}

fn check_key(s: &Strategy, deps: &PartitionDependencies) -> Result<(), String> {
    let (sql, mut names) = s.key()?;
    if names.is_empty() {
        let implicit = deps
            .unique_keys
            .iter()
            .find(|k| k.name == "PRIMARY")
            .or_else(|| {
                let mut eligible = deps
                    .unique_keys
                    .iter()
                    .filter(|k| !k.partial && k.columns.iter().all(|n| column(deps, n).is_ok_and(|c| !c.nullable)));
                let key = eligible.next()?;
                eligible.next().is_none().then_some(key)
            })
            .ok_or("KEY() requires a primary key or an unambiguous non-null unique key")?;
        if implicit.partial || implicit.columns.is_empty() {
            return Err("Cannot infer a whole-column KEY()".into());
        }
        names.clone_from(&implicit.columns);
    }
    let mut seen = HashSet::new();
    for name in &names {
        let col = column(deps, name)?;
        if s.columns_only() && !seen.insert(name.to_lowercase()) {
            return Err("Duplicate MySQL partition key column".into());
        }
        let ty = base(col);
        let unsupported = match s.method {
            Method::RangeColumns | Method::ListColumns => {
                bits(&ty).is_none()
                    && !matches!(ty.as_str(), "date" | "datetime" | "char" | "varchar" | "binary" | "varbinary")
            }
            Method::Key => ty.ends_with("blob") || ty.ends_with("text") || ty == "json",
            _ => (sql == id(name)? && bits(&ty).is_none()) || (sql.starts_with("UNIX_TIMESTAMP(") && ty != "timestamp"),
        };
        if unsupported {
            return Err(format!("Unsupported type for MySQL partition column {name}"));
        }
        for unique in &deps.unique_keys {
            if !unique.columns.iter().any(|k| k.eq_ignore_ascii_case(name)) {
                return Err(format!("Unique key {} must cover partition column {name} without a prefix", unique.name));
            }
        }
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum Value {
    Null,
    Number(i128),
    Text(String),
    Max,
}

// Only canonical ISO dates are comparable as strings. Reject invalid dates even
// if the session's SQL mode would silently coerce them.
fn date_key(text: &str, datetime: bool) -> Result<String, String> {
    let invalid = "Use a valid ISO date or datetime for the partition boundary";
    if !text.is_ascii() || text.len() < 10 || &text[4..5] != "-" || &text[7..8] != "-" {
        return Err(invalid.into());
    }
    let n = |s: &str| s.bytes().all(|b| b.is_ascii_digit()).then(|| s.parse::<u32>().ok()).flatten().ok_or(invalid);
    let year = n(&text[..4])?;
    let month = n(&text[5..7])?;
    let day = n(&text[8..10])?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => 0,
    };
    if year < 1000 || day == 0 || day > days {
        return Err(invalid.into());
    }
    if text.len() == 10 {
        return Ok(format!("{text} 00:00:00.000000"));
    }
    if !datetime
        || text.len() < 19
        || &text[10..11] != " "
        || &text[13..14] != ":"
        || &text[16..17] != ":"
        || n(&text[11..13])? > 23
        || n(&text[14..16])? > 59
        || n(&text[17..19])? > 59
    {
        return Err(invalid.into());
    }
    let fraction = if text.len() == 19 {
        ""
    } else {
        let part = text[19..].strip_prefix('.').ok_or(invalid)?;
        if part.is_empty() || part.len() > 6 || !part.bytes().all(|c| c.is_ascii_digit()) {
            return Err(invalid.into());
        }
        part
    };
    Ok(format!("{}.{fraction:0<6}", &text[..19]))
}

fn comparable(atom: &Atom, c: Option<&PartitionColumn>, range: bool) -> Result<Value, String> {
    let ty = c.map(base);
    match atom {
        Atom::Null if !range => Ok(Value::Null),
        Atom::MaxValue if range => Ok(Value::Max),
        Atom::Integer(text) => {
            let number = integer(text)?;
            if let Some(c) = c {
                let width = bits(&base(c)).ok_or("Expected a quoted text or date boundary")?;
                let unsigned = c.data_type.to_ascii_lowercase().contains("unsigned");
                let limit = 1i128 << (width - u32::from(!unsigned));
                if number < if unsigned { 0 } else { -limit } || number >= limit {
                    return Err("MySQL partition integer is outside the column range".into());
                }
            }
            Ok(Value::Number(number))
        }
        Atom::Text(s) => {
            if s.contains('\0') {
                return Err("NUL is not supported in MySQL partition values".into());
            }
            match ty.as_deref() {
                Some("date") => Ok(Value::Text(date_key(s, false)?)),
                Some("datetime") => Ok(Value::Text(date_key(s, true)?)),
                Some("binary" | "varbinary") => Ok(Value::Text(s.clone())),
                Some("char" | "varchar") => {
                    let collation = c.and_then(|c| c.collation.as_deref()).unwrap_or_default();
                    // Server-specific weights remain authoritative, particularly for accents.
                    let key = if collation.ends_with("_ci") { s.to_lowercase() } else { s.clone() };
                    Ok(Value::Text(key))
                }
                _ => Err("Expected an integer MySQL partition boundary".into()),
            }
        }
        _ => Err("MAXVALUE is for RANGE and NULL is for LIST values only".into()),
    }
}

pub(super) fn definition(def: &Definition, deps: &PartitionDependencies) -> Result<(), String> {
    if deps.has_foreign_keys
        || deps.has_fulltext
        || deps.columns.iter().any(|c| {
            matches!(
                base(c).as_str(),
                "geometry"
                    | "point"
                    | "linestring"
                    | "polygon"
                    | "multipoint"
                    | "multilinestring"
                    | "multipolygon"
                    | "geometrycollection"
            )
        })
    {
        return Err("MySQL InnoDB partitioning conflicts with foreign keys, FULLTEXT indexes or spatial columns".into());
    }
    let s = &def.strategy;
    check_key(s, deps)?;
    let count = match def.count {
        Some(n) if s.is_hash() && (def.items.is_empty() || def.items.len() == n as usize) => n as usize,
        None if !s.is_hash() => def.items.len(),
        _ => return Err("Invalid MySQL partition count or definition list".into()),
    };
    let child_count = match (&def.subpartition, def.subpartition_count) {
        (None, None) => 0,
        (Some(sub), Some(n)) if !s.is_hash() && sub.is_hash() && n > 0 => {
            check_key(sub, deps)?;
            n as usize
        }
        _ => return Err("RANGE/LIST subpartitions require a HASH/KEY method and positive count".into()),
    };
    if count == 0 || count > 8192 / child_count.max(1) {
        return Err("MySQL requires between 1 and 8192 partitions including subpartitions".into());
    }
    let explicit = def.items.iter().any(|p| !p.children.is_empty());
    let mut names = HashSet::new();
    let mut listed = HashSet::new();
    let mut previous = None;
    let cols = s.columns.iter().map(|name| column(deps, name)).collect::<Result<Vec<_>, _>>()?;
    for item in &def.items {
        for name in std::iter::once(&item.name).chain(item.children.iter().map(|c| &c.name)) {
            id(name)?;
            if !names.insert(name.to_lowercase()) {
                return Err("Duplicate partition or subpartition name".into());
            }
        }
        if explicit && item.children.len() != child_count {
            return Err("Define every subpartition with the same count per parent".into());
        }
        if s.is_hash() != item.values.is_empty() || s.is_range() && item.values.len() != 1 {
            return Err("Incorrect number of MySQL partition values".into());
        }
        for tuple in &item.values {
            if tuple.len() != cols.len().max(1) {
                return Err("MySQL partition tuple does not match the partition key".into());
            }
            let values = tuple
                .iter()
                .enumerate()
                .map(|(i, v)| comparable(v, cols.get(i).copied(), s.is_range()))
                .collect::<Result<Vec<_>, _>>()?;
            if s.is_range() {
                if previous.as_ref().is_some_and(|old| old >= &values) {
                    return Err("RANGE boundaries must be strictly increasing".into());
                }
                previous = Some(values);
            } else if !listed.insert(values) {
                return Err("Duplicate MySQL LIST value".into());
            }
        }
    }
    Ok(())
}

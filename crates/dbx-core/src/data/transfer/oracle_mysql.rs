//! Oracle → MySQL: validate the shared DDL plan and project exact values before
//! the Oracle driver can decode NUMBER as binary floating point.
use super::*;
use dbx_types::types::exact_decimal_literal;
use serde_json::Value;

pub(super) fn is_pair(source: &DatabaseType, target: &DatabaseType) -> bool {
    matches!((source, target), (DatabaseType::Oracle, DatabaseType::Mysql))
}

fn decimal_args(kind: &str) -> Option<(u8, u8)> {
    let (_, args) = kind.split_once('(')?;
    let args = args.strip_suffix(')')?;
    let (p, s) = args.split_once(',').unwrap_or((args, "0"));
    let (p, s) = (p.trim().parse().ok()?, s.trim().parse().ok()?);
    (p > 0 && p <= 65 && s <= p && s <= 30).then_some((p, s))
}

pub(super) fn mapped_type(raw: &str) -> Result<Option<String>, String> {
    let kind = raw.trim().to_ascii_uppercase();
    let base = kind.split('(').next().unwrap().trim();
    let mapped = match base {
        // Bounded compromise: 35 integer and 30 fractional digits. Check every value.
        "NUMBER" if kind == "NUMBER" => "DECIMAL(65,30)".into(),
        "NUMBER" => {
            let (p, s) = decimal_args(&kind).filter(|(p, _)| *p <= 38).ok_or_else(|| {
                format!("Unsupported Oracle {raw}: require 1 <= precision <= 38 and 0 <= scale <= min(precision, 30)")
            })?;
            if kind.contains(',') {
                format!("DECIMAL({p},{s})")
            } else {
                format!("DECIMAL({p})")
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(mapped))
}

pub(super) fn validate_schema(columns: &[db::ColumnInfo]) -> Result<(), String> {
    for c in columns {
        mapped_type(&c.data_type).map_err(|e| format!("Column '{}': {e}", c.name))?;
    }
    Ok(())
}
#[derive(Debug)]
enum NumberTarget {
    Decimal(u8, u8, bool),
    Integer(i128, i128),
}

impl NumberTarget {
    fn parse(target: &str) -> Option<Self> {
        let unsigned = target.split_whitespace().any(|s| s == "UNSIGNED" || s == "ZEROFILL");
        let base = target.split([' ', '(']).next()?;
        let bits = match base {
            "TINYINT" => 8,
            "SMALLINT" => 16,
            "MEDIUMINT" => 24,
            "INT" | "INTEGER" => 32,
            "BIGINT" => 64,
            "DECIMAL" | "NUMERIC" => {
                let kind = target.split_once(')').map(|(ty, _)| format!("{ty})"))?;
                let (p, s) = decimal_args(&kind)?;
                return Some(Self::Decimal(p, s, unsigned));
            }
            _ => return None,
        };
        let limit = 1i128 << (bits - 1);
        Some(if unsigned { Self::Integer(0, 2 * limit - 1) } else { Self::Integer(-limit, limit - 1) })
    }

    fn literal(&self, value: &str) -> Option<String> {
        match *self {
            Self::Decimal(p, s, unsigned) => {
                exact_decimal_literal(value, p, s).filter(|v| !unsigned || !v.starts_with('-'))
            }
            Self::Integer(min, max) => {
                let text = exact_decimal_literal(value, 20, 0)?;
                (min..=max).contains(&text.parse().ok()?).then_some(text)
            }
        }
    }
}

pub(super) struct Projection {
    pub sql: String,
    numbers: Vec<(usize, String, String, NumberTarget)>,
}

pub(super) fn projection(
    columns: &[db::ColumnInfo],
    names: &[String],
    targets: &[db::ColumnInfo],
) -> Result<Projection, String> {
    let mut expressions = Vec::new();
    let mut numbers = Vec::new();
    for (index, (column, name)) in columns.iter().zip(names).enumerate() {
        let quoted = quote_identifier(&column.name, &DatabaseType::Oracle);
        let Some(_) = mapped_type(&column.data_type)? else {
            expressions.push(quoted);
            continue;
        };
        let target = targets
            .iter()
            .find(|c| c.name.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("Missing MySQL column '{name}'"))?
            .data_type
            .to_ascii_uppercase();
        let domain = NumberTarget::parse(&target)
            .ok_or_else(|| format!("Unsupported exact Oracle NUMBER destination for '{name}': {target}"))?;
        numbers.push((index, name.clone(), target, domain));
        expressions.push(format!("TO_CHAR({quoted}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''') AS {quoted}"));
    }
    Ok(Projection { sql: expressions.join(", "), numbers })
}

impl Projection {
    pub(super) fn normalize(&self, rows: &mut [Vec<Value>], offset: u64) -> Result<(), String> {
        for (row_index, row) in rows.iter_mut().enumerate() {
            for (index, name, target, domain) in &self.numbers {
                let error = || {
                    format!(
                        "Row {}, column '{name}': exact Oracle NUMBER cannot be represented as {target}",
                        offset + row_index as u64 + 1
                    )
                };
                let cell = row.get_mut(*index).ok_or_else(error)?;
                if cell.is_null() {
                    continue;
                }
                let literal = cell.as_str().and_then(|v| domain.literal(v)).ok_or_else(error)?;
                *cell = Value::Number(literal.parse().map_err(|_| error())?);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;

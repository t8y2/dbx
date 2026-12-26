//! PostgreSQL sequence types, bounds-driven type selection, and DDL capabilities.
//!
//! PostgreSQL sequence objects only accept `smallint`, `integer` or `bigint`
//! (`CREATE SEQUENCE ... AS <type>`). openGauss reports internal storage-width
//! names such as `int16` (its 16-byte integer) from
//! `information_schema.sequences`, which are neither valid PostgreSQL `AS`
//! operands nor safe to map to a fixed width: the same `int16` name is used
//! for ordinary and large sequences. Pick the smallest PostgreSQL type that can
//! represent the sequence's declared bounds instead, and fail explicitly when no
//! PostgreSQL sequence type can.
//!
//! The capability helpers answer the other half of the problem: openGauss
//! rejects the `AS <type>` clause and `IF NOT EXISTS` on some releases, and it
//! reports a PostgreSQL 9.2 version number on every release, so the decision
//! must come from the database type instead of the reported version.

use crate::models::connection::DatabaseType;

/// A PostgreSQL sequence data type together with the range it can represent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PostgresSequenceType {
    pub name: &'static str,
    pub min: i128,
    pub max: i128,
}

const SMALLINT: PostgresSequenceType =
    PostgresSequenceType { name: "smallint", min: i16::MIN as i128, max: i16::MAX as i128 };
const INTEGER: PostgresSequenceType =
    PostgresSequenceType { name: "integer", min: i32::MIN as i128, max: i32::MAX as i128 };
const BIGINT: PostgresSequenceType =
    PostgresSequenceType { name: "bigint", min: i64::MIN as i128, max: i64::MAX as i128 };

/// PostgreSQL's supported sequence data types, narrowest first.
pub const POSTGRES_SEQUENCE_TYPES: &[PostgresSequenceType] = &[SMALLINT, INTEGER, BIGINT];

fn parse_bound(value: &str, label: &str) -> Result<i128, String> {
    let trimmed = value.trim();
    trimmed.parse::<i128>().map_err(|_| format!("invalid {label} for PostgreSQL sequence: {trimmed}"))
}

/// Pick the smallest PostgreSQL sequence type that contains both declared bounds.
pub fn postgres_sequence_type_for_bounds(min_value: &str, max_value: &str) -> Result<&'static str, String> {
    let min = parse_bound(min_value, "MINVALUE")?;
    let max = parse_bound(max_value, "MAXVALUE")?;
    if min > max {
        return Err(format!("invalid sequence bounds: MINVALUE {min} is greater than MAXVALUE {max}"));
    }
    for candidate in POSTGRES_SEQUENCE_TYPES {
        if min >= candidate.min && max <= candidate.max {
            return Ok(candidate.name);
        }
    }
    Err(format!(
        "sequence bounds MINVALUE {min}, MAXVALUE {max} cannot be represented by PostgreSQL sequence types (smallint, integer, bigint)"
    ))
}

fn canonical_postgres_type(data_type: &str) -> Option<&'static str> {
    match data_type.trim().to_ascii_lowercase().as_str() {
        "smallint" | "int2" => Some("smallint"),
        "integer" | "int4" | "int" => Some("integer"),
        "bigint" | "int8" => Some("bigint"),
        _ => None,
    }
}

/// Resolve the PostgreSQL `AS <type>` operand for a source sequence definition.
///
/// A source that already reports a PostgreSQL type keeps that type when its
/// bounds fit. Anything else (notably openGauss's storage-width names such as
/// `int16`) is selected from the declared bounds. An explicit error is returned
/// when no PostgreSQL sequence type can represent the range, so a transfer that
/// cannot be expressed fails loudly instead of narrowing the sequence silently.
pub fn resolve_postgres_sequence_data_type(
    data_type: &str,
    min_value: &str,
    max_value: &str,
) -> Result<String, String> {
    if let Some(canonical) = canonical_postgres_type(data_type) {
        let min = parse_bound(min_value, "MINVALUE")?;
        let max = parse_bound(max_value, "MAXVALUE")?;
        let bounds = POSTGRES_SEQUENCE_TYPES
            .iter()
            .find(|candidate| candidate.name == canonical)
            .expect("canonical PostgreSQL sequence type is listed");
        if min >= bounds.min && max <= bounds.max {
            return Ok(canonical.to_string());
        }
        // Keep the explicit failure message from the range selector rather
        // than silently changing a declared type.
        return Err(format!(
            "sequence bounds MINVALUE {min}, MAXVALUE {max} exceed declared PostgreSQL sequence type {canonical}"
        ));
    }
    postgres_sequence_type_for_bounds(min_value, max_value).map(str::to_string)
}

/// PostgreSQL-family engines whose sequence DDL takes the `AS <type>` operand.
///
/// Their sequence metadata reports PostgreSQL type names, so the bounds-driven
/// type selection in [`resolve_postgres_sequence_data_type`] applies to them.
pub fn is_postgres_sequence_family(db_type: DatabaseType) -> bool {
    matches!(
        db_type,
        DatabaseType::Postgres
            | DatabaseType::Gaussdb
            | DatabaseType::OpenGauss
            | DatabaseType::Redshift
            | DatabaseType::Kingbase
            | DatabaseType::Highgo
            | DatabaseType::Uxdb
            | DatabaseType::Kwdb
            | DatabaseType::Vastbase
            | DatabaseType::Gbase8c
    )
}

/// Whether a target accepts `CREATE/ALTER SEQUENCE ... AS <type>`.
///
/// openGauss rejects the clause on every release with
/// `syntax error at or near "AS"` (verified on 3.0 and 7.0), and it reports a
/// PostgreSQL 9.2 version number on every release, so the capability cannot be
/// derived from the version. Plain PostgreSQL gates the clause on 10+, the
/// release that introduced `pg_sequence`.
pub fn postgres_sequence_as_clause_supported(db_type: DatabaseType, server_version_num: Option<i32>) -> bool {
    match db_type {
        DatabaseType::OpenGauss => false,
        DatabaseType::Postgres => server_version_num.is_none_or(|version| version >= 100_000),
        _ => true,
    }
}

/// Whether a target accepts openGauss's `LARGE SEQUENCE` syntax
/// (`CREATE/ALTER/DROP LARGE SEQUENCE`).
///
/// Only openGauss stores a separate sequence category (`relkind` `L` / `Z`,
/// 127-bit default range `2^127 - 1`); plain PostgreSQL and the other
/// PostgreSQL-compatible engines reject the keyword. Verified on openGauss 3.0
/// and 7.0.
pub fn postgres_large_sequence_supported(db_type: DatabaseType) -> bool {
    db_type == DatabaseType::OpenGauss
}

/// Whether a target accepts `IF NOT EXISTS` on `CREATE INDEX` / `CREATE SEQUENCE`.
///
/// openGauss 3.0 rejects it with `syntax error at or near "not exists"` while
/// openGauss 7 accepts it; the plain statement works on both, so the family
/// stays on the plain form. Plain PostgreSQL gained the syntax in 9.5.
pub fn postgres_ddl_if_not_exists_supported(db_type: DatabaseType, server_version_num: Option<i32>) -> bool {
    match db_type {
        DatabaseType::OpenGauss => false,
        DatabaseType::Postgres => server_version_num.is_none_or(|version| version >= 90_500),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_gauss_int16_uses_the_declared_bounds_not_the_width_name() {
        // openGauss reports int16 (16-byte integer) in
        // information_schema.sequences. A sequence with bigint-compatible
        // bounds must migrate as bigint, not smallint (issue #17006).
        assert_eq!(resolve_postgres_sequence_data_type("int16", "1", "9223372036854775807").unwrap(), "bigint");
        assert_eq!(resolve_postgres_sequence_data_type("int16", "1", "32767").unwrap(), "smallint");
        assert_eq!(resolve_postgres_sequence_data_type("int16", "-2147483648", "2147483647").unwrap(), "integer");
        assert!(resolve_postgres_sequence_data_type("int16", "1", "170141183460469231731687303715884105727")
            .unwrap_err()
            .contains("cannot be represented"));
    }

    #[test]
    fn postgres_declared_types_are_preserved_when_bounds_fit() {
        assert_eq!(resolve_postgres_sequence_data_type("bigint", "1", "999").unwrap(), "bigint");
        assert_eq!(resolve_postgres_sequence_data_type("INT4", "-10", "10").unwrap(), "integer");
        assert_eq!(resolve_postgres_sequence_data_type("smallint", "1", "32767").unwrap(), "smallint");
        assert!(resolve_postgres_sequence_data_type("smallint", "1", "40000").unwrap_err().contains("exceed declared"));
    }

    #[test]
    fn out_of_range_bounds_are_reported_instead_of_narrowed() {
        // PostgreSQL rejects a MAXVALUE that does not fit the declared type
        // ("MAXVALUE (...) is out of range for sequence data type smallint"),
        // so a source that reports `int16` must not be migrated as smallint.
        assert_eq!(resolve_postgres_sequence_data_type("int16", "1", "9223372036854775807").unwrap(), "bigint");
        let error =
            resolve_postgres_sequence_data_type("int16", "1", "170141183460469231731687303715884105727").unwrap_err();
        assert!(error.contains("cannot be represented"), "{error}");
    }

    #[test]
    fn as_clause_capability_is_gated_by_target() {
        assert!(!postgres_sequence_as_clause_supported(DatabaseType::OpenGauss, Some(90204)));
        assert!(!postgres_sequence_as_clause_supported(DatabaseType::OpenGauss, None));
        assert!(!postgres_sequence_as_clause_supported(DatabaseType::Postgres, Some(90_426)));
        assert!(!postgres_sequence_as_clause_supported(DatabaseType::Postgres, Some(90_223)));
        assert!(postgres_sequence_as_clause_supported(DatabaseType::Postgres, Some(100_000)));
        assert!(postgres_sequence_as_clause_supported(DatabaseType::Postgres, None));
        assert!(postgres_sequence_as_clause_supported(DatabaseType::Kingbase, Some(90204)));
    }

    #[test]
    fn if_not_exists_capability_is_gated_by_target() {
        assert!(!postgres_ddl_if_not_exists_supported(DatabaseType::OpenGauss, Some(90204)));
        assert!(!postgres_ddl_if_not_exists_supported(DatabaseType::OpenGauss, None));
        assert!(postgres_ddl_if_not_exists_supported(DatabaseType::Postgres, Some(90_500)));
        assert!(!postgres_ddl_if_not_exists_supported(DatabaseType::Postgres, Some(90_426)));
        assert!(postgres_ddl_if_not_exists_supported(DatabaseType::Postgres, None));
        assert!(postgres_ddl_if_not_exists_supported(DatabaseType::Kingbase, Some(90204)));
    }

    #[test]
    fn postgres_sequence_family_covers_the_pg_wire_engines() {
        // The PostgreSQL-family list is a narrow allow-list, so the expectation is
        // pinned over the whole `DatabaseType` universe: every member outside the
        // family must stay rejected instead of silently inheriting the PG path.
        const FAMILY: &[DatabaseType] = &[
            DatabaseType::Postgres,
            DatabaseType::Gaussdb,
            DatabaseType::OpenGauss,
            DatabaseType::Redshift,
            DatabaseType::Kingbase,
            DatabaseType::Highgo,
            DatabaseType::Uxdb,
            DatabaseType::Kwdb,
            DatabaseType::Vastbase,
            DatabaseType::Gbase8c,
        ];
        for db in DatabaseType::ALL {
            let expected = FAMILY.contains(db);
            assert_eq!(is_postgres_sequence_family(*db), expected, "{db:?}");
        }
    }

    #[test]
    fn large_sequence_support_is_pinned_over_the_whole_database_type_universe() {
        // `LARGE SEQUENCE` is openGauss-only syntax, so the expectation is pinned
        // over every `DatabaseType` member: every other engine, including the
        // PostgreSQL-family ones, must stay rejected.
        for db in DatabaseType::ALL {
            assert_eq!(postgres_large_sequence_supported(*db), *db == DatabaseType::OpenGauss, "{db:?}");
        }
    }

    #[test]
    fn as_clause_capability_is_pinned_over_the_whole_database_type_universe() {
        // Classify every `DatabaseType` member: openGauss never accepts the clause,
        // plain PostgreSQL gates it on 10+, and every other target keeps the
        // long-standing typed form. A future member falls into the loose default,
        // so the expectation is spelled out per member, not just for the examples.
        for db in DatabaseType::ALL {
            match db {
                DatabaseType::Postgres => {
                    assert!(!postgres_sequence_as_clause_supported(*db, Some(90_426)), "{db:?}");
                    assert!(postgres_sequence_as_clause_supported(*db, Some(100_000)), "{db:?}");
                    assert!(postgres_sequence_as_clause_supported(*db, None), "{db:?}");
                }
                DatabaseType::OpenGauss => {
                    assert!(!postgres_sequence_as_clause_supported(*db, Some(90_204)), "{db:?}");
                    assert!(!postgres_sequence_as_clause_supported(*db, None), "{db:?}");
                }
                _ => {
                    assert!(postgres_sequence_as_clause_supported(*db, Some(90_426)), "{db:?}");
                    assert!(postgres_sequence_as_clause_supported(*db, None), "{db:?}");
                }
            }
        }
    }
}

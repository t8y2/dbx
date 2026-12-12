use super::{
    export_declaration_tokens, quote_postgres_identifier, routine_location_to_byte_offset, unquoted_keyword_is,
    DatabaseType, OracleDialect, Token, TokenWithSpan,
};
use serde_json::Value;
use std::ops::Range;

pub const ORACLE_EXPORT_SESSION_USER_SQL: &str = "SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM DUAL";

pub fn oracle_export_session_user(rows: &[Vec<Value>]) -> Result<&str, String> {
    let [row] = rows else { return Err("Cannot determine the export session user for grant visibility".into()) };
    grant_cell(row, 0)
}

pub fn oracle_grant_catalog_access_denied(error: &str) -> bool {
    ["ORA-00942", "ORA-01031", "OBE-00942", "OBE-01031"].iter().any(|code| error.contains(code))
}

pub struct OracleExportGrantCatalog {
    view: &'static str,
    owner_column: &'static str,
    columns: bool,
    hierarchy: bool,
}

impl OracleExportGrantCatalog {
    /// The privileged catalog is tried first; the second catalog is restricted to visible grants.
    pub fn for_export(database_type: DatabaseType, columns: bool) -> (Self, Self) {
        let (dba, all) = if columns {
            ("SYS.DBA_COL_PRIVS", "SYS.ALL_COL_PRIVS")
        } else {
            ("SYS.DBA_TAB_PRIVS", "SYS.ALL_TAB_PRIVS")
        };
        let hierarchy = !columns && database_type == DatabaseType::Oracle;
        let visible_owner =
            if columns && database_type == DatabaseType::OceanbaseOracle { "OWNER" } else { "TABLE_SCHEMA" };
        (
            Self { view: dba, owner_column: "OWNER", columns, hierarchy },
            Self { view: all, owner_column: visible_owner, columns, hierarchy },
        )
    }

    pub fn probe_sql(&self) -> String {
        format!("SELECT {} FROM {} WHERE 1 = 0", self.owner_column, self.view)
    }

    pub fn read_sql(&self, schema: &str, name: &str) -> String {
        let extra = if self.columns {
            ", COLUMN_NAME"
        } else if self.hierarchy {
            ", HIERARCHY"
        } else {
            ""
        };
        let literal = |text: &str| format!("'{}'", text.replace('\'', "''"));
        format!(
            "SELECT GRANTEE, PRIVILEGE, GRANTABLE{extra} FROM {} WHERE {} = {} AND TABLE_NAME = {}",
            self.view,
            self.owner_column,
            literal(schema),
            literal(name),
        )
    }

    pub fn grant_ddl(&self, row: &[Value], name: &str, schema: &str) -> Result<String, String> {
        let grantee = grant_cell(row, 0)?;
        let privilege = grant_cell(row, 1)?;
        if !privilege
            .split(' ')
            .all(|word| !word.is_empty() && word.bytes().all(|byte| byte.is_ascii_uppercase() || byte == b'_'))
        {
            return Err("Object grant metadata contains an invalid privilege name".into());
        }
        let grantee = if grantee == "PUBLIC" { grantee.to_owned() } else { quote_postgres_identifier(grantee) };
        let privilege = if self.columns {
            format!("{privilege} ({})", quote_postgres_identifier(grant_cell(row, 3)?))
        } else {
            privilege.to_owned()
        };
        let target = quote_postgres_identifier(name);
        let target = if schema.is_empty() { target } else { format!("{}.{target}", quote_postgres_identifier(schema)) };
        let hierarchy = if self.hierarchy && grant_flag(row, 3)? { " WITH HIERARCHY OPTION" } else { "" };
        let grantable = if grant_flag(row, 2)? { " WITH GRANT OPTION" } else { "" };
        Ok(format!("GRANT {privilege} ON {target} TO {grantee}{hierarchy}{grantable};"))
    }
}

fn grant_cell(row: &[Value], index: usize) -> Result<&str, String> {
    row.get(index)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Object grant metadata contains an invalid or missing field".into())
}

fn grant_flag(row: &[Value], index: usize) -> Result<bool, String> {
    match grant_cell(row, index)? {
        "YES" => Ok(true),
        "NO" => Ok(false),
        _ => Err("Object grant metadata contains an unrecognized option".into()),
    }
}

/// Native table metadata may append grants. The database exporter reads grants
/// separately so an unavailable catalog cannot look like an empty grant list.
pub fn prepare_oracle_family_export_table_ddl(
    source: &str,
    database_type: DatabaseType,
    include_storage: bool,
) -> Result<String, String> {
    let mut result = source.to_owned();
    for statement in crate::sql::statement_ranges_for_database(source, database_type).into_iter().rev() {
        let tokens = export_declaration_tokens(&OracleDialect {}, &statement.text, "table")?;
        if tokens.first().is_some_and(|token| unquoted_keyword_is(&token.token, "GRANT")) {
            let end = statement.end + usize::from(source.as_bytes().get(statement.end) == Some(&b';'));
            result.replace_range(statement.start..end, "");
        } else if database_type == DatabaseType::OceanbaseOracle && !include_storage {
            for range in oceanbase_storage_ranges(&statement.text, &tokens)?.into_iter().rev() {
                result.replace_range(statement.start + range.start..statement.start + range.end, "");
            }
        }
    }
    Ok(result)
}

fn oceanbase_storage_ranges(source: &str, tokens: &[TokenWithSpan]) -> Result<Vec<Range<usize>>, String> {
    let keyword = |index: usize, expected: &str| {
        tokens.get(index).is_some_and(|token| unquoted_keyword_is(&token.token, expected))
    };
    if !keyword(0, "CREATE") || !(1..=3).any(|index| keyword(index, "TABLE") || keyword(index, "INDEX")) {
        return Ok(Vec::new());
    }
    let mut ranges = Vec::new();
    let mut depth = 0usize;
    let mut after_definition = false;
    let mut index = 1;
    while let Some(token) = tokens.get(index) {
        match token.token {
            Token::LParen => depth += 1,
            Token::RParen => {
                depth = depth.checked_sub(1).ok_or("Invalid OceanBase table DDL parentheses")?;
                after_definition |= depth == 0;
            }
            _ => {}
        }
        if depth != 0 || !after_definition {
            index += 1;
            continue;
        }
        if keyword(index, "AS") || keyword(index, "PARTITION") {
            break;
        }
        let after = if keyword(index, "COMPRESS") && keyword(index + 1, "FOR") && keyword(index + 2, "ARCHIVE") {
            Some(index + 3)
        } else if keyword(index, "NOCOMPRESS") {
            Some(index + 1)
        } else if [
            "REPLICA_NUM",
            "BLOCK_SIZE",
            "TABLET_SIZE",
            "PCTFREE",
            "USE_BLOOM_FILTER",
            "ENABLE_MACRO_BLOCK_BLOOM_FILTER",
        ]
        .iter()
        .any(|option| keyword(index, option))
        {
            let value = index + 1 + usize::from(tokens.get(index + 1).is_some_and(|token| token.token == Token::Eq));
            if !tokens.get(value).is_some_and(|token| {
                matches!(token.token, Token::Number(_, _)) || keyword(value, "TRUE") || keyword(value, "FALSE")
            }) {
                return Err("Cannot identify an OceanBase storage attribute value".into());
            }
            Some(value + 1)
        } else {
            None
        };
        if let Some(after) = after {
            let start =
                routine_location_to_byte_offset(source, token.span.start).ok_or("Invalid storage attribute start")?;
            let end = routine_location_to_byte_offset(source, tokens[after - 1].span.end)
                .ok_or("Invalid storage attribute end")?;
            ranges.push(start..end);
            index = after;
        } else {
            index += 1;
        }
    }
    Ok(ranges)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_catalog_sql_preserves_oracle_family_differences() {
        let (dba, oracle) = OracleExportGrantCatalog::for_export(DatabaseType::Oracle, false);
        assert_eq!(dba.probe_sql(), "SELECT OWNER FROM SYS.DBA_TAB_PRIVS WHERE 1 = 0");
        assert!(oracle
            .read_sql("APP", "A'B")
            .contains("HIERARCHY FROM SYS.ALL_TAB_PRIVS WHERE TABLE_SCHEMA = 'APP' AND TABLE_NAME = 'A''B'"));
        let row = |values: &[&str]| values.iter().map(|value| Value::String((*value).to_owned())).collect::<Vec<_>>();
        assert_eq!(
            oracle.grant_ddl(&row(&["PUBLIC", "SELECT", "NO", "YES"]), "T", "APP").unwrap(),
            "GRANT SELECT ON \"APP\".\"T\" TO PUBLIC WITH HIERARCHY OPTION;"
        );
        let (_, oracle_columns) = OracleExportGrantCatalog::for_export(DatabaseType::Oracle, true);
        let (_, oceanbase_columns) = OracleExportGrantCatalog::for_export(DatabaseType::OceanbaseOracle, true);
        assert!(oracle_columns.read_sql("APP", "T").contains("WHERE TABLE_SCHEMA = 'APP'"));
        assert!(oceanbase_columns.read_sql("APP", "T").contains("WHERE OWNER = 'APP'"));
        assert_eq!(
            oceanbase_columns.grant_ddl(&row(&["R", "UPDATE", "YES", "NOTE"]), "T", "").unwrap(),
            "GRANT UPDATE (\"NOTE\") ON \"T\" TO \"R\" WITH GRANT OPTION;"
        );
        assert!(oracle_grant_catalog_access_denied("ORA-01031: insufficient privileges"));
        assert!(!oracle_grant_catalog_access_denied("ORA-00904: invalid identifier"));
    }

    #[test]
    fn strips_native_storage_and_embedded_grants_without_touching_logical_ddl() {
        let ddl = "CREATE TABLE APP.T (ID NUMBER PRIMARY KEY, NOTE VARCHAR2(30) DEFAULT 'PCTFREE=17') COMPRESS FOR ARCHIVE REPLICA_NUM = 1 BLOCK_SIZE = 16384 USE_BLOOM_FILTER = FALSE ENABLE_MACRO_BLOCK_BLOOM_FILTER = FALSE TABLET_SIZE = 134217728 PCTFREE = 17;\nCOMMENT ON TABLE APP.T IS 'GRANT SELECT and PCTFREE';\nGRANT SELECT ON APP.T TO R;";
        let portable = prepare_oracle_family_export_table_ddl(ddl, DatabaseType::OceanbaseOracle, false).unwrap();
        assert!(portable.contains("ID NUMBER PRIMARY KEY"));
        assert!(portable.contains("DEFAULT 'PCTFREE=17'"));
        assert!(portable.contains("IS 'GRANT SELECT and PCTFREE'"));
        assert!(!portable.contains("ENABLE_MACRO_BLOCK_BLOOM_FILTER"));
        assert!(!portable.contains("PCTFREE = 17"));
        assert!(!portable.contains("TO R;"));
        let native = prepare_oracle_family_export_table_ddl(ddl, DatabaseType::OceanbaseOracle, true).unwrap();
        assert!(native.contains("PCTFREE = 17"));
        assert!(!native.contains("TO R;"));
    }
}

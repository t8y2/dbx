//! What is of MySQL alone in changing the structure of a table: how its columns and
//! indexes become drafts, and what `dbx-core` has to know of the server to rebuild an
//! index. See `table_structure.rs`.

use dbx_core::connection::AppState;
use dbx_core::db::ColumnInfo;
use dbx_core::db_admin_sql::{MysqlAutoIncrementSqlOptions, build_mysql_auto_increment_sql};
use dbx_core::query::QueryExecutionOptions;
use dbx_core::schema::{get_mysql_table_auto_increment_core, list_object_statistics_core};
use dbx_core::table_structure_sql::{
    ColumnExtra, ColumnGenerated, EditableStructureColumn, EditableStructureIndex, MysqlTableCharsetChange,
    TableStructureSqlOptions, build_mysql_table_charset_change_sql,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::session::Target;
use crate::table::run;

/// What the statements for a table of MySQL depend on besides its drafts.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MysqlTable {
    /// The table's own, which its columns need not repeat.
    pub(crate) collation: Option<String>,
    pub(crate) engine: String,
    /// The next number of the column that counts, when it could be read.
    counter: Option<String>,
    version: String,
    server_comment: String,
}

/// What the whole table is told, as it is or as it shall be.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct MysqlOptions {
    engine: String,
    pub(crate) charset: String,
    pub(crate) collation: String,
    counter: String,
}

/// What there is to choose from.
#[derive(Default, Serialize)]
pub(crate) struct Choices {
    engines: Vec<String>,
    charsets: Vec<Charset>,
}

#[derive(Serialize)]
struct Charset {
    name: String,
    /// Its default first.
    collations: Vec<String>,
}

impl Choices {
    /// A list that cannot be read stays empty.
    pub(crate) async fn read(state: &AppState, target: &Target) -> Self {
        let rows = async |sql: &str| match run(state, target, sql, QueryExecutionOptions::default()).await {
            Ok(result) => {
                let text = |cell: &Value| cell.as_str().unwrap_or_default().trim().to_string();
                result.rows.iter().map(|row| row.iter().map(text).collect::<Vec<_>>()).collect()
            }
            Err(_) => Vec::new(),
        };
        let engines = rows("SHOW ENGINES").await; // Engine, Support
        let charsets = rows("SHOW CHARACTER SET").await; // Charset, Description, Default collation
        let collations = rows("SHOW COLLATION").await; // Collation, Charset
        let usable = |row: &&Vec<String>| row.len() > 1 && matches!(row[1].as_str(), "YES" | "DEFAULT");
        let of = |charset: &Vec<String>| {
            let mut names: Vec<_> = collations
                .iter()
                .filter(|row| row.len() > 1 && row[1] == charset[0])
                .map(|row| row[0].clone())
                .collect();
            names.sort_by_key(|name| *name != charset[2]);
            Charset { name: charset[0].clone(), collations: names }
        };
        Self {
            engines: engines.iter().filter(usable).map(|row| row[0].clone()).collect(),
            charsets: charsets.iter().filter(|row| row.len() > 2).map(of).collect(),
        }
    }
}

impl MysqlTable {
    pub(crate) fn options(&self) -> MysqlOptions {
        let collation = self.collation.clone().unwrap_or_default();
        MysqlOptions {
            engine: self.engine.clone(),
            // The name of a collation begins with that of its character set.
            charset: collation.split('_').next().unwrap_or_default().into(),
            collation,
            counter: self.counter.clone().unwrap_or_default(),
        }
    }

    pub(crate) fn new_engine(&self, options: &MysqlOptions) -> Option<String> {
        let engine = options.engine.trim();
        (!engine.is_empty() && !engine.eq_ignore_ascii_case(self.engine.trim())).then(|| engine.into())
    }

    /// The statements for the character set and the counter, and what is wrong with them.
    pub(crate) fn option_statements(
        &self,
        table: &TableStructureSqlOptions,
        database: &str,
        options: &MysqlOptions,
        columns: &[EditableStructureColumn],
    ) -> Result<(Vec<String>, Vec<String>), String> {
        let was = self.options();
        let same = |a: &str, b: &str| a.trim().eq_ignore_ascii_case(b.trim());
        let (mut statements, mut warnings) = (Vec::new(), Vec::new());
        if !options.charset.trim().is_empty()
            && !(same(&options.charset, &was.charset) && same(&options.collation, &was.collation))
        {
            let collation = Some(options.collation.trim().to_string()).filter(|name| !name.is_empty());
            let change = MysqlTableCharsetChange { charset: options.charset.trim().into(), collation };
            let made = build_mysql_table_charset_change_sql(table, change);
            statements.extend(made.statements);
            warnings.extend(made.warnings);
        }
        let counts = |column: &EditableStructureColumn| {
            !column.marked_for_drop && column.extra.as_ref().is_some_and(|extra| extra.auto_increment == Some(true))
        };
        if self.counter.is_some() && options.counter != was.counter && columns.iter().any(counts) {
            statements.push(build_mysql_auto_increment_sql(MysqlAutoIncrementSqlOptions {
                database_type: table.database_type,
                driver_profile: table.driver_profile.clone(),
                schema: Some(database.into()),
                table_name: table.table_name.clone(),
                value: options.counter.clone(),
            })?);
        }
        Ok((statements, warnings))
    }

    /// What cannot be read is left out, as in the web client: then a statement says more
    /// than it had to, or an index with an order of its own cannot be changed.
    pub(crate) async fn read(state: &AppState, target: &Target, schema: &str, name: &str) -> Self {
        let (id, database) = (&target.connection_id, &target.database);
        let statistics = list_object_statistics_core(state, id, database, schema).await.unwrap_or_default();
        let table = statistics.into_iter().find(|entry| entry.name == name);
        let server = state.connection_database_info(id, Some(database)).await.ok().flatten().unwrap_or_default();
        Self {
            counter: get_mysql_table_auto_increment_core(state, id, database, name).await.ok().flatten(),
            engine: table.as_ref().and_then(|table| table.engine.clone()).unwrap_or_default(),
            collation: table.and_then(|table| table.collation),
            version: server.product_version.unwrap_or_default(),
            server_comment: server.server_comment.unwrap_or_default(),
        }
    }

    /// The columns of an index have directions in MySQL 8 alone. The builder refuses to
    /// lose them; see `mysqlIndexOrder.ts`.
    pub(crate) fn keep_directions(&self, indexes: &mut [EditableStructureIndex]) {
        let server = format!("{} {}", self.version, self.server_comment).to_lowercase();
        let others = ["mariadb", "tidb", "oceanbase", "doris", "starrocks", "gauss", "polardb", "vitess", "percona"];
        let known = self.version.starts_with("8.") && !others.iter().any(|other| server.contains(other));
        if !known || !self.engine.is_empty() && !self.engine.eq_ignore_ascii_case("innodb") {
            return;
        }
        // Without a name or a column an index is only told that it needs them.
        let complete = |index: &&mut EditableStructureIndex| !index.name.trim().is_empty() && !index.columns.is_empty();
        for index in indexes.iter_mut().filter(complete) {
            let ordered = match &index.original {
                Some(original) => original.index_type.as_deref().is_some_and(|kind| kind.eq_ignore_ascii_case("BTREE")),
                None => matches!(index.index_type.as_str(), "" | "BTREE") && !self.engine.is_empty(),
            };
            if !ordered {
                continue;
            }
            let direction = |column: &String| {
                let original = index.original.as_ref()?;
                let at = original.columns.iter().position(|name| name == column)?;
                original.key_directions.get(at).cloned()
            };
            let directions: Vec<_> =
                index.columns.iter().map(|column| direction(column).unwrap_or_else(|| "ASC".into())).collect();
            index.key_directions = serde_json::from_value(json!(directions)).ok();
            index.mysql_order_context = serde_json::from_value(json!({
                "version": self.version, "engine": self.engine, "serverComment": self.server_comment,
            }))
            .ok();
        }
    }
}

/// A column as the drafts have it: `''` for an empty default, and the values of an enum
/// spelled as the draft would spell them.
pub(crate) fn as_drafted(column: &mut ColumnInfo) {
    let base = column.data_type.split('(').next().unwrap_or_default().trim().to_lowercase();
    let holds_text =
        ["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set"].contains(&base.as_str());
    if holds_text && column.column_default.as_deref() == Some("") {
        column.column_default = Some("''".into());
    }
    if let Some(values) = column.enum_values.as_ref().filter(|values| base == "enum" && !values.is_empty()) {
        let literal = |value: &String| format!("'{}'", value.replace('\\', r"\\").replace('\'', "''"));
        column.data_type = format!("enum({})", values.iter().map(literal).collect::<Vec<_>>().join(","));
    }
}

pub(crate) fn column_extra(extra: Option<&str>) -> ColumnExtra {
    let extra = extra.unwrap_or_default();
    let has = |words| extra.to_lowercase().contains(words).then_some(true);
    ColumnExtra {
        auto_increment: has("auto_increment"),
        on_update_current_timestamp: has("on update current_timestamp"),
        generated: generated(extra),
        ..Default::default()
    }
}

fn generated(extra: &str) -> Option<ColumnGenerated> {
    const MARK: &str = "generated always as";
    let rest = extra[extra.to_ascii_lowercase().find(MARK)? + MARK.len()..].trim_start().strip_prefix('(')?;
    let (expression, storage) = rest.rsplit_once(')')?;
    let storage = storage.trim().to_uppercase();
    let stored = storage.starts_with("STORED") || storage.starts_with("PERSISTENT");
    Some(ColumnGenerated {
        expression: expression.trim().into(),
        storage: Some(if stored { "STORED" } else { "VIRTUAL" }.into()),
    })
    .filter(|generated| !generated.expression.is_empty())
}

/// A column that is computed has no value of another origin.
pub(crate) fn leave_computed(column: &mut EditableStructureColumn) {
    if let Some(extra) = column.extra.as_mut().filter(|extra| extra.generated.is_some()) {
        extra.auto_increment = None;
        extra.on_update_current_timestamp = None;
        column.default_value.clear();
    }
}

/// The types of the server, in the order of the web client.
pub(crate) const TYPES: &[&str] = &[
    "tinyint",
    "tinyint unsigned",
    "smallint",
    "smallint unsigned",
    "mediumint",
    "mediumint unsigned",
    "int",
    "int unsigned",
    "integer",
    "integer unsigned",
    "bigint",
    "bigint unsigned",
    "float",
    "double",
    "double precision",
    "real",
    "decimal",
    "numeric",
    "bit",
    "boolean",
    "bool",
    "serial",
    "char",
    "varchar",
    "tinytext",
    "text",
    "mediumtext",
    "longtext",
    "binary",
    "varbinary",
    "tinyblob",
    "blob",
    "mediumblob",
    "longblob",
    "enum",
    "set",
    "date",
    "datetime",
    "timestamp",
    "time",
    "year",
    "json",
    "geometry",
    "point",
    "linestring",
    "polygon",
    "multipoint",
    "multilinestring",
    "multipolygon",
    "geometrycollection",
];

/// The length a type starts with. MySQL 8 warns of a width on an integer or a float.
pub(crate) fn starting_length(name: &str) -> Option<&'static str> {
    Some(match name {
        "enum" | "set" => return None,
        "decimal" | "numeric" => "10,0",
        "char" | "binary" | "bit" => "1",
        "varchar" | "varbinary" => "255",
        "year" => "4",
        _ => "",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_column_is_drafted_as_the_web_client_does() {
        let column = |data_type: &str, default: Option<&str>, values: Option<Vec<String>>| {
            let mut column = ColumnInfo {
                data_type: data_type.into(),
                column_default: default.map(Into::into),
                enum_values: values,
                ..Default::default()
            };
            as_drafted(&mut column);
            (column.data_type, column.column_default)
        };
        assert_eq!(column("varchar(20)", Some(""), None), ("varchar(20)".into(), Some("''".into())));
        assert_eq!(column("varbinary(20)", Some(""), None).1.as_deref(), Some(""));
        assert_eq!(column("text", None, None).1, None);
        let values = Some(vec!["it's".into(), r"a\b".into()]);
        assert_eq!(column("enum('it''s','a\\b')", None, values).0, r"enum('it''s','a\\b')");
    }

    #[test]
    fn the_options_of_a_table_are_changed_after_its_columns() {
        let table = MysqlTable {
            collation: Some("utf8mb4_0900_ai_ci".into()),
            engine: "InnoDB".into(),
            counter: Some("4".into()),
            ..Default::default()
        };
        let options: TableStructureSqlOptions =
            serde_json::from_value(json!({ "databaseType": "mysql", "tableName": "t", "columns": [] })).unwrap();
        let counting: Vec<EditableStructureColumn> = serde_json::from_value(json!([{ "id": "a", "name": "a",
            "dataType": "int", "isNullable": false, "extra": { "autoIncrement": true } }]))
        .unwrap();
        let made =
            |changed: &MysqlOptions, columns| table.option_statements(&options, "d", changed, columns).unwrap().0;
        let mut changed = table.options();
        assert_eq!((changed.charset.as_str(), made(&changed, &counting).len()), ("utf8mb4", 0));
        assert_eq!(table.new_engine(&MysqlOptions { engine: "innodb".into(), ..changed.clone() }), None);
        (changed.charset, changed.collation, changed.counter) = ("latin1".into(), String::new(), "9".into());
        let charset = "ALTER TABLE `t` DEFAULT CHARACTER SET latin1;";
        assert_eq!(made(&changed, &counting), [charset, "ALTER TABLE `d`.`t` AUTO_INCREMENT = 9;"]);
        assert_eq!(made(&changed, &[]), [charset]);
    }

    #[test]
    fn the_extra_of_a_column_is_read() {
        let extra = column_extra(Some("DEFAULT_GENERATED on update CURRENT_TIMESTAMP"));
        assert_eq!((extra.auto_increment, extra.on_update_current_timestamp), (None, Some(true)));
        assert_eq!(column_extra(Some("auto_increment")).auto_increment, Some(true));
        let computed = column_extra(Some("GENERATED ALWAYS AS (lower(`a`)) STORED")).generated.unwrap();
        assert_eq!((computed.expression.as_str(), computed.storage.as_deref()), ("lower(`a`)", Some("STORED")));
        assert!(column_extra(None).generated.is_none());
    }
}

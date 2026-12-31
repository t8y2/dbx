//! Bulk read for enumerated, fully qualified relations. A missing entry
//! means "use the ordinary loader", never "this table has no columns".
use super::*;

pub const MAX_TABLES: usize = 64;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub struct Table {
    pub schema: String,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub connection_id: String,
    pub database: String,
    pub tables: Vec<Table>,
    /// Only for the first page of a native MySQL table. Diagram and documentation
    /// callers require foreign keys, so partial batches are always opt-in.
    #[serde(default)]
    pub columns_and_indexes_only: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub table: Table,
    pub columns: Vec<db::ColumnInfo>,
    pub indexes: Vec<db::IndexInfo>,
    pub foreign_keys: Vec<db::ForeignKeyInfo>,
}

pub async fn load(state: &AppState, request: Request) -> Result<Vec<Metadata>, String> {
    load_with_concurrency(state, request, 3).await
}

pub(crate) async fn load_with_concurrency(
    state: &AppState,
    request: Request,
    concurrency: usize,
) -> Result<Vec<Metadata>, String> {
    let Request { connection_id, database, tables, columns_and_indexes_only } = request;
    if tables.len() > MAX_TABLES {
        return Err(format!("Metadata batch exceeds {MAX_TABLES} tables"));
    }
    if columns_and_indexes_only {
        let [table] = tables.as_slice() else { return Ok(Vec::new()) };
        if database.is_empty() || table.name.is_empty() || (!table.schema.is_empty() && table.schema != database) {
            return Ok(Vec::new());
        }
        let config = connection_config(state, &connection_id).await;
        if !config.as_ref().is_some_and(|c| {
            is_native_mysql_browser_config(c)
                && c.mysql_connection_limit == 0
                && !c
                    .transport_layers
                    .iter()
                    .any(|layer| matches!(layer, crate::models::connection::TransportLayerConfig::HttpTunnel(_)))
        }) {
            return Ok(Vec::new());
        }
        return retry_metadata_connection(state, &connection_id, Some(&database), || async {
            let key = if config.as_ref().is_some_and(mysql_browser_can_share_database_list_pool) {
                state.mysql_table_read_pool(&connection_id, &database).await?
            } else {
                state.get_or_create_metadata_pool_for_session(&connection_id, Some(&database), None).await?
            };
            let Some(PoolKind::Mysql(pool, MysqlMode::Normal)) = clone_metadata_pool(state, &key).await else {
                return Ok(Vec::new());
            };
            let database = database.as_str();
            let (columns, indexes) =
                read_mysql_browser(state, &connection_id, database, &key, &pool, |pool| async move {
                    db::mysql::table_open_metadata(&pool, database, &table.name).await
                })
                .await?;
            Ok(vec![Metadata {
                table: table.clone(),
                columns: deduplicate_column_infos(columns),
                indexes,
                foreign_keys: Vec::new(),
            }])
        })
        .await;
    }
    if tables.is_empty()
        || !connection_config(state, &connection_id).await.as_ref().is_some_and(is_native_postgres_config)
    {
        return Ok(Vec::new());
    }
    let key = state.get_or_create_metadata_pool_for_session(&connection_id, Some(&database), None).await?;
    let Some(PoolKind::Postgres(pool)) = clone_metadata_pool(state, &key).await else {
        return Ok(Vec::new());
    };
    load_postgres(&pool, tables, concurrency).await
}

fn relation_names(tables: Vec<Table>) -> Vec<(String, String)> {
    tables
        .into_iter()
        .filter(|t| !t.schema.is_empty() && !t.name.is_empty())
        .map(|t| (t.schema, t.name))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

async fn load_postgres(
    pool: &deadpool_postgres::Pool,
    tables: Vec<Table>,
    concurrency: usize,
) -> Result<Vec<Metadata>, String> {
    let names = relation_names(tables);
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let relations = db::postgres::resolve_relation_oids(pool, &names).await?;
    if relations.is_empty() {
        return Ok(Vec::new());
    }
    let (mut columns, mut indexes, mut foreign_keys) = postgres_metadata_batch!(
        @limited pool, concurrency < 3,
        ("columns", db::postgres::get_columns_for_relations(pool, &relations)),
        ("indexes", db::postgres::list_indexes_for_relations(pool, &relations)),
        ("foreign keys", db::postgres::list_foreign_keys_for_relations(pool, &names)),
    )?;
    Ok(relations
        .into_iter()
        .filter_map(|(oid, schema, name)| {
            let columns = deduplicate_column_infos(columns.remove(&oid)?);
            let foreign_keys = foreign_keys.remove(&(schema.clone(), name.clone())).unwrap_or_default();
            Some(Metadata {
                table: Table { schema, name },
                columns,
                indexes: indexes.remove(&oid).unwrap_or_default(),
                foreign_keys,
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(schema: &str, name: &str) -> Table {
        Table { schema: schema.into(), name: name.into() }
    }

    #[test]
    fn metadata_batch_preserves_exact_pairs_and_excludes_unscoped_reads() {
        let names = relation_names(vec![
            table("a.b", "c"),
            table("a", "b.c"),
            table("A", "b.c"),
            table("a", "b.c"),
            table("", "unknown"),
        ]);
        assert_eq!(names, vec![("A".into(), "b.c".into()), ("a".into(), "b.c".into()), ("a.b".into(), "c".into())]);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a disposable PostgreSQL database"]
    async fn metadata_batch_matches_individual_reads() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").unwrap();
        let pool = db::postgres::connect(&url, Duration::from_secs(10)).await.unwrap();
        let schema = format!("dbx_batch_{}", std::process::id());
        let other = format!("{schema}_other");
        let client = pool.get().await.unwrap();
        client.batch_execute(&format!(r#"
            CREATE SCHEMA {schema};
            CREATE SCHEMA {other};
            CREATE TABLE {schema}."Parent" (a int,b int,primary key(a,b));
            CREATE TABLE {schema}."child.table" (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, a int, b int, label text DEFAULT 'x', FOREIGN KEY(a,b) REFERENCES {schema}."Parent" ON DELETE CASCADE);
            CREATE UNIQUE INDEX label_idx ON {schema}."child.table" (lower(label)) INCLUDE (b) WHERE a IS NOT NULL;
            COMMENT ON COLUMN {schema}."child.table".a IS 'comment';
            CREATE TABLE {other}."Parent" (z text);
            CREATE TABLE {schema}.parent (x integer);
        "#)).await.unwrap();
        drop(client);
        let tables = vec![
            table(&schema, "Parent"),
            table(&other, "Parent"),
            table(&schema, "child.table"),
            table(&schema, "parent"),
        ];
        let mut input = tables.clone();
        input.push(table(&schema, "missing"));
        input.push(tables[2].clone());
        let batch = load_postgres(&pool, input, 3).await.unwrap();
        assert_eq!(batch.len(), tables.len());
        let serial = load_postgres(&pool, tables.clone(), 1).await.unwrap();
        assert_eq!(serial.len(), tables.len());
        for item in &batch {
            let sequential = serial.iter().find(|v| v.table == item.table).unwrap();
            assert_eq!(serde_json::to_value(item).unwrap(), serde_json::to_value(sequential).unwrap());
        }
        for table in tables {
            let actual = batch.iter().find(|item| item.table == table).unwrap();
            let columns = db::postgres::get_columns(&pool, &table.schema, &table.name).await.unwrap();
            let indexes = db::postgres::list_indexes(&pool, &table.schema, &table.name).await.unwrap();
            let foreign_keys = db::postgres::list_foreign_keys(&pool, &table.schema, &table.name).await.unwrap();
            assert_eq!(serde_json::to_value(&actual.columns).unwrap(), serde_json::to_value(columns).unwrap());
            assert_eq!(serde_json::to_value(&actual.indexes).unwrap(), serde_json::to_value(indexes).unwrap());
            assert_eq!(
                serde_json::to_value(&actual.foreign_keys).unwrap(),
                serde_json::to_value(foreign_keys).unwrap()
            );
        }
        pool.get().await.unwrap().batch_execute(&format!("DROP SCHEMA {schema}, {other} CASCADE")).await.unwrap();
    }
}

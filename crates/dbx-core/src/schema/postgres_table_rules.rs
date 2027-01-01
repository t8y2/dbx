use super::pg_ident;
use crate::db::ddl_scan;
use crate::db::postgres::{pg_error_to_string_plain, PostgresTextClient};

// 隔离反解析时的搜索路径，让规则的目标和动作引用都保留模式名。视图的内部规则由视图 DDL 负责。
const TABLE_RULES_SQL: &str =
    "WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied) \
     SELECT n.nspname, c.relname, r.rulename, r.ev_enabled::pg_catalog.text, pg_catalog.pg_get_ruledef(r.oid, false) \
     FROM pg_catalog.pg_rewrite r \
     JOIN pg_catalog.pg_class c ON c.oid = r.ev_class \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     CROSS JOIN dbx_search_path path_guard \
     WHERE path_guard.applied IS NOT NULL AND (n.nspname, c.relname) IN \
       (SELECT * FROM unnest($1::pg_catalog.text[], $2::pg_catalog.text[])) \
       AND c.relkind IN ('r', 'p', 'f') AND r.ev_type <> '1' \
     ORDER BY n.nspname, c.relname, r.rulename";

// 只取实际建表的关系，避免把分区引用的父表或其他模式的同名表也算进来。
pub(crate) fn rendered_relations(ddl: &str) -> impl Iterator<Item = (String, String)> + '_ {
    ddl_scan::top_level_statement_ranges(ddl)
        .into_iter()
        .filter_map(|range| ddl_scan::parse_create_table_relation(&ddl[range]))
}

pub(crate) async fn table_rules(
    pool: &deadpool_postgres::Pool,
    relations: &[(String, String)],
) -> Result<Vec<String>, String> {
    let client = pool.get().await.map_err(|error| error.to_string())?;
    let client = PostgresTextClient::new(&client);
    let (schemas, tables): (Vec<_>, Vec<_>) =
        relations.iter().map(|(schema, table)| (schema.as_str(), table.as_str())).unzip();
    let rows = client.query(TABLE_RULES_SQL, &[&schemas, &tables]).await.map_err(pg_error_to_string_plain)?;
    rows.iter()
        .map(|row| {
            let schema: String = row.try_get(0).map_err(pg_error_to_string_plain)?;
            let table: String = row.try_get(1).map_err(pg_error_to_string_plain)?;
            let name: String = row.try_get(2).map_err(pg_error_to_string_plain)?;
            let enabled: String = row.try_get(3).map_err(pg_error_to_string_plain)?;
            let definition: String = row.try_get(4).map_err(pg_error_to_string_plain)?;
            rule_ddl(&schema, &table, &name, &enabled, &definition)
        })
        .collect()
}

fn rule_ddl(schema: &str, table: &str, name: &str, enabled: &str, definition: &str) -> Result<String, String> {
    let definition = definition.trim().trim_end_matches(';');
    if definition.is_empty() {
        return Err(format!("Missing PostgreSQL rule definition for {schema}.{table}.{name}"));
    }
    // CREATE RULE 默认只在普通会话生效，其他状态必须显式还原，尤其不能重新启用禁用的规则。
    let action = match enabled {
        "O" => return Ok(format!("{definition};")),
        "D" => "DISABLE",
        "R" => "ENABLE REPLICA",
        "A" => "ENABLE ALWAYS",
        _ => return Err(format!("Unknown PostgreSQL rule state for {schema}.{table}.{name}: {enabled}")),
    };
    Ok(format!(
        "{definition};\nALTER TABLE ONLY {}.{} {action} RULE {};",
        pg_ident(schema),
        pg_ident(table),
        pg_ident(name)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgres_table_rules_restore_exact_names_state_and_multi_action_sql() {
        let rule = r#"CREATE RULE "log""it" AS ON INSERT TO "tenant.a"." Log " DO ALSO (NOTIFY a; NOTIFY b;);"#;
        assert_eq!(rule_ddl("tenant.a", " Log ", "log\"it", "O", rule).unwrap(), rule);
        for (state, action) in [("D", "DISABLE"), ("R", "ENABLE REPLICA"), ("A", "ENABLE ALWAYS")] {
            let ddl = rule_ddl("tenant.a", " Log ", "log\"it", state, rule).unwrap();
            assert_eq!(ddl, format!("{rule}\nALTER TABLE ONLY \"tenant.a\".\" Log \" {action} RULE \"log\"\"it\";"));
        }
    }

    #[test]
    fn postgres_table_rules_reject_missing_definitions_and_unknown_states() {
        assert!(rule_ddl("s", "t", "r", "O", "  ").is_err());
        assert!(rule_ddl("s", "t", "r", "?", "CREATE RULE r AS ON DELETE TO t DO NOTHING").is_err());
    }

    #[test]
    fn postgres_table_rules_follow_only_created_relations_in_the_ddl() {
        let root = r#"CREATE TABLE "app"."events" (note text DEFAULT ';') PARTITION BY LIST (note);"#;
        let leaf = r#"CREATE TABLE "a.b"."leaf""1" PARTITION OF "app"."events" DEFAULT;"#;
        let comment = r#"COMMENT ON TABLE "app"."events" IS '; CREATE TABLE "x"."y" (id int);';"#;
        let root_pair = ("app".to_string(), "events".to_string());
        let leaf_pair = ("a.b".to_string(), "leaf\"1".to_string());
        assert_eq!(rendered_relations(root).collect::<Vec<_>>(), std::slice::from_ref(&root_pair));
        assert_eq!(rendered_relations(leaf).collect::<Vec<_>>(), std::slice::from_ref(&leaf_pair));
        let tree = format!("{root}\n{comment}\n{leaf}");
        assert_eq!(rendered_relations(&tree).collect::<Vec<_>>(), [root_pair, leaf_pair]);
    }

    #[test]
    fn postgres_table_rules_limit_deparsing_to_selected_tables_and_preserve_qualification() {
        assert!(TABLE_RULES_SQL.contains("(n.nspname, c.relname) IN"));
        assert!(TABLE_RULES_SQL.contains("unnest($1::pg_catalog.text[], $2::pg_catalog.text[])"));
        assert!(TABLE_RULES_SQL.contains("c.relkind IN ('r', 'p', 'f') AND r.ev_type <> '1'"));
        assert!(TABLE_RULES_SQL.contains("pg_catalog.set_config('search_path', '', true)"));
        assert!(TABLE_RULES_SQL.contains("pg_catalog.pg_get_ruledef(r.oid, false)"));
        assert!(TABLE_RULES_SQL.contains("ORDER BY n.nspname, c.relname, r.rulename"));
    }
}

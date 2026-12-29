use super::*;
use crate::types::mysql_partition::{PartitionColumn, PartitionEntry, PartitionLeaf, UniqueKey};
use serde_json::json;

fn table() -> PartitionCatalog {
    let columns = [("id", "bigint unsigned"), ("created_on", "date"), ("city", "varchar(80)")]
        .into_iter()
        .map(|(name, ty)| PartitionColumn {
            name: name.into(),
            data_type: ty.into(),
            nullable: false,
            collation: (name == "city").then(|| "utf8mb4_0900_ai_ci".into()),
        })
        .collect();
    PartitionCatalog {
        database: "app".into(),
        table: "orders".into(),
        server_version: "8.0.27".into(),
        server_comment: "MySQL Community Server - GPL".into(),
        time_zone: "+00:00".into(),
        server_uuid: "fixture".into(),
        sql_mode: String::new(),
        character_set: "utf8mb4".into(),
        collation: "utf8mb4_0900_ai_ci".into(),
        engine: "InnoDB".into(),
        create_table: Some(
            "CREATE TABLE `orders` (`id` bigint unsigned, `created_on` date, `city` varchar(80)) ENGINE=InnoDB".into(),
        ),
        layout: None,
        dependencies: PartitionDependencies { columns, ..Default::default() },
    }
}
fn leaf(name: &str, position: usize) -> PartitionLeaf {
    PartitionLeaf { name: name.into(), position: position as u32, comment: String::new(), estimated_rows: None }
}
fn existing(method: &str, clause: &str, expression: &str, rows: &[(&str, Option<&str>)]) -> PartitionCatalog {
    let mut t = table();
    t.create_table.as_mut().unwrap().push_str(&format!("\n/*!50500 PARTITION BY {clause} */"));
    t.layout = Some(PartitionLayout {
        method: method.into(),
        expression: Some(expression.into()),
        submethod: None,
        subexpression: None,
        entries: rows
            .iter()
            .enumerate()
            .map(|(i, (name, value))| PartitionEntry {
                parent: leaf(name, i + 1),
                description: value.map(String::from),
                children: vec![],
            })
            .collect(),
    });
    t
}
fn dates(max: bool) -> PartitionCatalog {
    let suffix = if max { ", PARTITION `p_future` VALUES LESS THAN MAXVALUE ENGINE = InnoDB" } else { "" };
    let mut rows = vec![("p0", Some("'2026-03-01'")), ("p_march", Some("'2026-04-01'"))];
    if max {
        rows.push(("p_future", Some("MAXVALUE")));
    }
    let mut t = existing(
        "RANGE COLUMNS",
        &format!(
            "RANGE COLUMNS(`created_on`) (PARTITION p0 VALUES LESS THAN ('2026-03-01') ENGINE = InnoDB, \
            PARTITION `p_march` VALUES LESS THAN ('2026-04-01') COMMENT = 'March' ENGINE = InnoDB{suffix})"
        ),
        "created_on",
        &rows,
    );
    t.layout.as_mut().unwrap().entries[1].parent.comment = "March".into();
    t
}
fn item(name: &str, atom: Atom) -> Item {
    Item { name: name.into(), values: vec![vec![atom]], comment: String::new(), children: vec![] }
}
fn date(name: &str, value: &str) -> Item {
    item(name, Atom::Text(value.into()))
}
fn strategy(method: Method) -> Strategy {
    Strategy { method, linear: false, algorithm: None, columns: vec![], expression: None }
}
fn keyed(count: u32) -> Definition {
    Definition {
        strategy: Strategy { columns: vec!["id".into()], ..strategy(Method::Key) },
        subpartition: None,
        subpartition_count: None,
        count: Some(count),
        items: vec![],
    }
}

#[test]
fn ordinary_unknown_and_missing_definitions_cannot_be_interchanged() {
    assert_eq!(design(&table()).state, State::Ordinary);
    let mut t = dates(true);
    t.create_table = None;
    assert_eq!(design(&t).state, State::Unsupported);
    assert!(plan(&t, &Change::Remove).is_err());
    let mut t = dates(true);
    t.layout.as_mut().unwrap().entries[0].parent.name = "moved".into();
    assert_eq!(design(&t).state, State::Unsupported);
    let mut t = dates(true);
    t.create_table = t.create_table.map(|v| v.replace("ENGINE = InnoDB", "TABLESPACE ts ENGINE = InnoDB"));
    let blocked = design(&t);
    assert_eq!(blocked.state, State::Unsupported);
    assert!(blocked.layout.is_some());
    let mut t = table();
    t.engine = "MyISAM".into();
    assert_eq!(design(&t).state, State::Unsupported);
}

#[test]
fn disagreement_between_catalog_and_ddl_preserves_details_but_blocks_all_plans() {
    for change in ["key", "missing", "bound", "comment", "subexpression", "trailing"] {
        let mut t = dates(true);
        let layout = t.layout.as_mut().unwrap();
        match change {
            "key" => layout.expression = Some("city".into()),
            "missing" => layout.entries[0].description = None,
            "bound" => layout.entries[0].description = Some("'2030-01-01'".into()),
            "comment" => layout.entries[1].parent.comment.clear(),
            "subexpression" => layout.subexpression = Some("id".into()),
            _ => layout.entries[2].description = Some("MAXVALUE,1".into()),
        }
        let snapshot = design(&t);
        assert_eq!(snapshot.state, State::Unsupported, "{change}");
        assert!(snapshot.layout.is_some());
        assert!(plan(&t, &Change::Remove).is_err());
    }
}

#[test]
fn server_key_algorithm_may_span_multiple_conditional_comments() {
    let t = existing(
        "LINEAR KEY",
        "LINEAR KEY */ /*!50611 ALGORITHM = 1 */ /*!50500 (`id`) PARTITIONS 2",
        "id",
        &[("p0", None), ("p1", None)],
    );
    let preview = plan(&t, &Change::Resize { count: 3 }).unwrap();
    assert_eq!(preview.after.unwrap().strategy.algorithm, Some(1));
}

#[test]
fn subpartition_metadata_matches_leaf_comments_and_keys_not_parent_comments() {
    let mut t = existing(
        "RANGE",
        "RANGE (YEAR(`created_on`)) SUBPARTITION BY HASH (`id`) (PARTITION p0 VALUES LESS THAN (2027) \
         COMMENT = 'parent' (SUBPARTITION s0 COMMENT = 'first' ENGINE = InnoDB, SUBPARTITION s1 ENGINE = InnoDB))",
        "year(`created_on`)",
        &[("p0", Some("2027"))],
    );
    let layout = t.layout.as_mut().unwrap();
    layout.submethod = Some("HASH".into());
    layout.subexpression = Some("`id`".into());
    layout.entries[0].children = vec![leaf("s0", 1), leaf("s1", 2)];
    layout.entries[0].children[0].comment = "first".into();
    let def = design(&t).definition.unwrap();
    assert_eq!(def.items[0].comment, "parent");
    assert!(definition::items(&t, &def.strategy, &def.items).is_err());
    assert_eq!(def.subpartition_count, Some(2));
    t.layout.as_mut().unwrap().entries[0].children[0].comment.clear();
    assert_eq!(design(&t).state, State::Unsupported);
}

#[test]
fn implicit_subpartitions_inherit_the_parent_comment_on_mysql_84() {
    let mut t = existing("RANGE", "RANGE (`id`) SUBPARTITION BY HASH (`id`) SUBPARTITIONS 2 (PARTITION march VALUES LESS THAN (10) COMMENT = 'month' ENGINE = InnoDB)", "id", &[("march",Some("10"))]);
    let layout = t.layout.as_mut().unwrap();
    layout.submethod = Some("HASH".into());
    layout.subexpression = Some("`id`".into());
    layout.entries[0].children = vec![leaf("marchsp0", 1), leaf("marchsp1", 2)];
    for child in &mut layout.entries[0].children {
        child.comment = "month".into();
    }
    let def = design(&t).definition.unwrap();
    assert_eq!(def.items[0].comment, "month");
    assert!(def.items[0].children.is_empty());
    t.layout.as_mut().unwrap().entries[0].children[1].comment = "other".into();
    assert_eq!(design(&t).state, State::Unsupported);
}

#[test]
fn server_comments_are_not_allowed_in_new_table_drafts_and_literals_use_the_session_mode() {
    let mut t = table();
    let def = keyed(2);
    let injected =
        "CREATE TABLE `orders` (`id` bigint) /*!80000 ENGINE=InnoDB */ PARTITION BY KEY (`id`) PARTITIONS 2;";
    assert!(parse::verify_create(&t, injected, &def).is_err());
    let extra = "CREATE TABLE `orders` (`id` bigint); SELECT 1; PARTITION BY KEY (`id`) PARTITIONS 2;";
    assert!(parse::verify_create(&t, extra, &def).is_err());
    for mode in ["", "STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES"] {
        t.sql_mode = mode.into();
        let mut def = design(&dates(false)).definition.unwrap();
        def.strategy = Strategy { columns: vec!["city".into()], ..strategy(Method::ListColumns) };
        def.items = vec![date("p0", r"a\b'c; /* text */")];
        def.items[0].comment = r"it's a \ path".into();
        let clause = definition::render(&t, &t.dependencies, &def).unwrap();
        let sql = format!("{} {clause};", t.create_table.as_deref().unwrap());
        assert!(sql.contains(if mode.is_empty() { r"a\\b''c" } else { r"a\b''c" }));
        parse::verify_create(&t, &sql, &def).unwrap();
    }
}

#[test]
fn append_or_split_the_maxvalue_partition_without_dropping_data() {
    let april = date("p_april", "2026-05-01");
    let add = Change::Add { items: vec![april.clone()] };
    let ordinary = plan(&dates(false), &add).unwrap();
    assert_eq!(
        ordinary.sql,
        "ALTER TABLE `orders` ADD PARTITION (PARTITION `p_april` VALUES LESS THAN ('2026-05-01'));"
    );
    assert!(plan(&dates(true), &add).is_err());
    let split =
        Change::Reorganize { sources: vec!["p_future".into()], items: vec![april, item("p_future", Atom::MaxValue)] };
    let preview = plan(&dates(true), &split).unwrap();
    assert!(preview.sql.contains("REORGANIZE PARTITION `p_future` INTO"));
    assert!(!preview.sql.contains("DROP"));
    assert_eq!(preview.after.unwrap().items.len(), 4);
    assert_eq!(preview.before.unwrap().items[1].comment, "March");
}

#[test]
fn moving_a_boundary_requires_neighbors_and_preserves_total_coverage() {
    let t = dates(true);
    let change = |a: &str, b: &str, upper: &str| Change::Reorganize {
        sources: vec![a.into(), b.into()],
        items: vec![date("earlier", "2026-03-02"), date("march", upper)],
    };
    assert!(plan(&t, &change("p0", "p_march", "2026-04-01")).is_ok());
    assert!(plan(&t, &change("p0", "p_future", "2026-04-01")).is_err());
    assert!(plan(&t, &change("p0", "p_march", "2026-04-02")).is_err());
    for value in ["2026-02-29", "2026-04-01", "2026-03-01", "2026-13-01"] {
        assert!(plan(&dates(false), &Change::Add { items: vec![date("p_new", value)] }).is_err());
    }
}

#[test]
fn list_tuple_membership_is_checked_across_all_source_partitions() {
    let t = existing(
        "LIST COLUMNS",
        "LIST COLUMNS (`city`, `id`) (PARTITION a VALUES IN (('x,y',1),('NULL',2)), PARTITION b VALUES IN ((NULL,3)))",
        "city,id",
        &[("a", Some("('x,y',1),('NULL',2)")), ("b", Some("(NULL,3)"))],
    );
    let mut items = design(&t).definition.unwrap().items;
    let value = items[0].values.pop().unwrap();
    items[1].values.push(value);
    let rearrange = |items| Change::Reorganize { sources: vec!["a".into(), "b".into()], items };
    let sql = plan(&t, &rearrange(items.clone())).unwrap().sql;
    assert!(sql.contains("(('x,y', 1))"));
    assert!(sql.contains("((NULL, 3), ('NULL', 2))"));
    items[1].values.pop();
    assert!(plan(&t, &rearrange(items)).is_err());
    let mut duplicate = date("c", "X,Y");
    duplicate.values[0].push(Atom::Integer("1".into()));
    let change = Change::Add { items: vec![duplicate] };
    let check = || plan(&t, &change).unwrap().text_check(&t, &change).unwrap().unwrap();
    assert_eq!(check().columns()[0].values, ["x,y", "NULL", "X,Y"]);
    assert!(check().validate(&[vec![2, 1, 2]]).is_err());
    check().validate(&[vec![2, 1, 3]]).unwrap();
}

#[test]
fn text_ranges_use_server_ranks_including_neighbors_and_tuple_tiebreakers() {
    let t = existing(
        "RANGE COLUMNS",
        "RANGE COLUMNS (`city`, `id`) (PARTITION a VALUES LESS THAN ('ä',1), PARTITION b VALUES LESS THAN ('z',2))",
        "city,id",
        &[("a", Some("'ä',1")), ("b", Some("'z',2"))],
    );
    assert!(design(&t).definition.is_some());
    let mut next = date("c", "Z");
    next.values[0].push(Atom::Integer("3".into()));
    let change = Change::Add { items: vec![next] };
    let check = || plan(&t, &change).unwrap().text_check(&t, &change).unwrap().unwrap();
    assert_eq!(check().columns()[0].collation.as_deref(), Some("utf8mb4_0900_ai_ci"));
    check().validate(&[vec![1, 2, 2]]).unwrap();
    assert!(check().validate(&[vec![1, 2, 1]]).is_err());
    assert!(check().validate(&[vec![1, 2]]).is_err());
    assert!(check().validate(&[]).is_err());
}

#[test]
fn create_text_comparison_follows_emitted_charset_and_collation() {
    let mut t = table();
    t.create_table = None;
    let mut def = keyed(2);
    def.count = None;
    def.strategy = Strategy { columns: vec!["city".into()], ..strategy(Method::ListColumns) };
    def.items = vec![date("a", "ä"), date("b", "A")];
    for (encoding, collation, table, expected) in [
        ("", "", false, (None, None)),
        ("", "", true, (Some("utf8mb4"), Some("utf8mb4_bin"))),
        ("latin1", "", true, (Some("latin1"), None)),
        ("", "utf8mb4_0900_as_cs", true, (None, Some("utf8mb4_0900_as_cs"))),
    ] {
        let options = serde_json::from_value(json!({"databaseType":"mysql","tableName":"orders","mysqlEngine":"InnoDB","columns":[{"id":"c1","name":"city","dataType":"VARCHAR(40)","isNullable":true,"characterSet":encoding,"collation":collation}]})).unwrap();
        let change = Change::Create {
            options,
            charset: table
                .then(|| MysqlTableCharsetChange { charset: "utf8mb4".into(), collation: Some("utf8mb4_bin".into()) }),
            definition: def.clone(),
        };
        let check = plan(&t, &change).unwrap().text_check(&t, &change).unwrap().unwrap();
        let c = &check.columns()[0];
        assert_eq!((c.charset.as_deref(), c.collation.as_deref()), expected);
        assert!(check.validate(&[vec![1, 1]]).is_err());
    }
}

#[test]
fn byte_literals_are_read_only_and_cannot_be_created_as_text() {
    let mut t = existing(
        "LIST COLUMNS",
        "LIST COLUMNS (`city`) (PARTITION a VALUES IN (_binary 0x61,_binary 0xFF))",
        "city",
        &[("a", Some("_binary 0x61,_binary 0xFF"))],
    );
    for ty in ["binary(4)", "varbinary(8)"] {
        t.dependencies.columns[2].data_type = ty.into();
        assert!(design(&t).blocked_reason.unwrap().contains("BINARY"));
        let mut ordinary = table();
        ordinary.dependencies = t.dependencies.clone();
        let mut def = keyed(2);
        def.strategy.columns = vec!["city".into()];
        assert!(plan(&ordinary, &Change::Enable { definition: def.clone() }).is_ok());
        for method in [Method::ListColumns, Method::RangeColumns] {
            def.strategy.method = method;
            def.count = None;
            def.items = vec![date("a", "bytes")];
            assert!(plan(&ordinary, &Change::Enable { definition: def.clone() }).unwrap_err().contains("BINARY"));
        }
    }
}

#[test]
fn range_columns_are_lexicographic_and_integers_are_not_floats() {
    let t = existing(
        "RANGE COLUMNS",
        "RANGE COLUMNS(id,created_on) (PARTITION p0 VALUES LESS THAN (9007199254740992,MAXVALUE))",
        "id,created_on",
        &[("p0", Some("9007199254740992,MAXVALUE"))],
    );
    let mut next = item("p1", Atom::Integer("9007199254740993".into()));
    assert!(plan(&t, &Change::Add { items: vec![next.clone()] }).is_err());
    next.values[0].push(Atom::Text("2026-01-01".into()));
    assert!(plan(&t, &Change::Add { items: vec![next] }).unwrap().sql.contains("9007199254740993"));
}

#[test]
fn key_and_hash_resize_by_delta_and_reject_named_drop() {
    for method in ["KEY", "HASH", "LINEAR KEY", "LINEAR HASH"] {
        let algorithm = if method.ends_with("KEY") { " ALGORITHM = 2" } else { "" };
        let t = existing(
            method,
            &format!("{method}{algorithm} (`id`) PARTITIONS 8"),
            "id",
            &["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"].map(|name| (name, None)),
        );
        let preview = plan(&t, &Change::Resize { count: 6 }).unwrap();
        assert_eq!(preview.sql, "ALTER TABLE `orders` COALESCE PARTITION 2;");
        assert_eq!(preview.before.unwrap().strategy.label(), method);
        assert!(plan(&t, &Change::Resize { count: 11 }).unwrap().sql.ends_with("ADD PARTITION PARTITIONS 3;"));
        for count in [0, 8, 8193] {
            assert!(plan(&t, &Change::Resize { count }).is_err());
        }
        assert!(plan(&t, &Change::Drop { name: "p0".into() }).is_err());
    }
}

#[test]
fn partition_names_are_identifiers_not_sql_and_clear_does_not_drop() {
    let t = dates(true);
    let drop = plan(&t, &Change::Drop { name: "p_march".into() }).unwrap();
    assert_eq!(drop.impact, Impact::DropDataAndDefinition);
    assert_eq!(drop.after.unwrap().items.len(), 2);
    let clear = plan(&t, &Change::Truncate { name: "p_march".into() }).unwrap();
    assert_eq!(clear.impact, Impact::ClearData);
    assert_eq!(clear.before, clear.after);
    assert!(plan(&t, &Change::Truncate { name: "missing".into() }).is_err());
    let last = existing("LIST", "LIST (`id`) (PARTITION a VALUES IN (1,2))", "id", &[("a", Some("1,2"))]);
    assert!(plan(&last, &Change::Drop { name: "a".into() }).is_err());
    let quoted = plan(&last, &Change::Add { items: vec![item("a`b", Atom::Integer("9".into()))] }).unwrap();
    assert!(quoted.sql.contains("`a``b`"));
    assert!(plan(&last, &Change::Add { items: vec![item("A", Atom::Integer("9".into()))] }).is_err());
}

#[test]
fn subpartition_names_and_counts_must_match_globally() {
    let mut def = design(&dates(false)).definition.unwrap();
    def.subpartition =
        Some(Strategy { linear: true, algorithm: Some(2), columns: vec!["id".into()], ..strategy(Method::Key) });
    def.subpartition_count = Some(2);
    let enable = |definition| plan(&table(), &Change::Enable { definition });
    assert!(enable(def.clone())
        .unwrap()
        .sql
        .contains("SUBPARTITION BY LINEAR KEY ALGORITHM = 2 (`id`) SUBPARTITIONS 2"));
    // Explicit subpartitions carry their own comments, not the parent’s.
    for item in &mut def.items {
        item.comment.clear();
    }
    def.items[0].children = vec![
        Subpartition { name: "s0".into(), comment: String::new() },
        Subpartition { name: "s1".into(), comment: String::new() },
    ];
    assert!(enable(def.clone()).is_err());
    def.items[1].children = def.items[0].children.clone();
    assert!(enable(def.clone()).is_err());
    def.items[1].children[0].name = "s2".into();
    def.items[1].children[1].name = "s3".into();
    assert!(enable(def.clone()).is_ok());
    def.subpartition_count = Some(4097);
    assert!(enable(def).is_err());
}

#[test]
fn implicit_key_and_column_coverage_require_usable_unique_indexes() {
    let mut t = table();
    let mut def = keyed(2);
    def.strategy.columns.clear();
    let change = Change::Enable { definition: def };
    assert!(plan(&t, &change).is_err());
    t.dependencies.unique_keys.push(UniqueKey { name: "PRIMARY".into(), columns: vec!["id".into()], partial: false });
    assert!(plan(&t, &change).unwrap().sql.contains("KEY () PARTITIONS 2"));
    t.dependencies.unique_keys.push(UniqueKey {
        name: "unique_date".into(),
        columns: vec!["created_on".into()],
        partial: false,
    });
    assert!(plan(&t, &change).is_err());
    t.dependencies.unique_keys.clear();
    t.dependencies.has_foreign_keys = true;
    assert!(plan(&t, &Change::Enable { definition: keyed(3) }).is_err());
}

#[test]
fn expressions_require_a_complete_allowed_grammar_and_real_columns() {
    let build = |expr: &str| {
        let mut def = keyed(2);
        def.strategy = Strategy { expression: Some(expr.into()), ..strategy(Method::Hash) };
        plan(&table(), &Change::Enable { definition: def })
    };
    assert!(build("YEAR(created_on) + id DIV 3").unwrap().sql.contains("YEAR(`created_on`) + `id` DIV 3"));
    for expr in [
        "id; SELECT 1",
        "1",
        "other",
        "RAND()",
        "id +",
        "id) /*",
        "YEAR(created_on) trailing",
        "EXTRACT(WEEK FROM created_on)",
    ] {
        assert!(build(expr).is_err(), "{expr}");
    }
}

#[test]
fn not_every_mysql_compatible_protocol_version_is_native_mysql() {
    let mut t = table();
    for version in ["5.7.44", "8.x", "8.0.27-TiDB", "8.0.33-MariaDB", "8.0.27-MyCat"] {
        t.server_version = version.into();
        assert_eq!(design(&t).state, State::Unsupported);
    }
    t.server_version = "8.4.6".into();
    assert_eq!(design(&t).state, State::Ordinary);
    t.server_comment = "ShardingSphere-Proxy".into();
    assert!(plan(&t, &Change::Enable { definition: keyed(3) }).is_err());
}

#[test]
fn formatting_a_key_does_not_request_a_full_table_rebuild() {
    let t = existing("HASH", "HASH (`id`) PARTITIONS 2", "id", &[("p0", None), ("p1", None)]);
    let mut def = design(&t).definition.unwrap();
    def.strategy.expression = Some(" id ".into());
    assert!(plan(&t, &Change::Repartition { definition: def }).unwrap_err().contains("unchanged"));
}

#[test]
fn enable_replace_and_remove_are_separate_intents() {
    let change = Change::Repartition { definition: keyed(4) };
    assert!(plan(&table(), &change).is_err());
    assert!(plan(&dates(true), &Change::Enable { definition: keyed(4) }).is_err());
    let replace = plan(&dates(true), &change).unwrap();
    assert_eq!(replace.impact, Impact::Rebuild);
    assert_eq!(replace.sql, "ALTER TABLE `orders` PARTITION BY KEY (`id`) PARTITIONS 4;");
    let remove = plan(&dates(true), &Change::Remove).unwrap();
    assert_eq!(remove.sql, "ALTER TABLE `orders` REMOVE PARTITIONING;");
    assert!(remove.after.is_none());
    assert!(plan(&table(), &Change::Remove).is_err());
}

#[test]
fn partitioned_create_keeps_the_ordinary_mysql_options_and_all_indexes_inline() {
    let mut t = table();
    t.create_table = None;
    let options:TableStructureSqlOptions=serde_json::from_value(json!({"databaseType":"mysql","tableName":"orders","mysqlEngine":"InnoDB",
        "mysqlAutoIncrementValue":"42","tableComment":"orders table", "columns":[
            {"id":"c1","name":"id","dataType":"BIGINT","isNullable":false,"isPrimaryKey":true,"extra":{"autoIncrement":true}},
            {"id":"c2","name":"label","dataType":"VARCHAR(40)","isNullable":true}],
        "indexes":[{"id":"i1","name":"by_label","columns":["label"]},{"id":"i2","name":"by_id","columns":["id","label"],"isUnique":true}]})).unwrap();
    let create = |options| Change::Create {
        options: Box::new(options),
        charset: Some(MysqlTableCharsetChange { charset: "utf8mb4".into(), collation: Some("utf8mb4_bin".into()) }),
        definition: keyed(4),
    };
    let preview = plan(&t, &create(options.clone())).unwrap();
    for part in [
        "CREATE TABLE `orders`",
        "INDEX `by_label`",
        "UNIQUE INDEX `by_id`",
        "ENGINE = InnoDB",
        "DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
        "AUTO_INCREMENT = 42",
        "COMMENT = 'orders table'",
        "PARTITION BY KEY (`id`) PARTITIONS 4;",
    ] {
        assert!(preview.sql.contains(part), "{part}: {}", preview.sql);
    }
    // A partitioned CREATE must preserve per-key order in the inline unique index.
    let mut ordered = options.clone();
    ordered.indexes[1] = serde_json::from_value(json!({
        "id": "i2", "name": "by_id", "columns": ["id", "label"], "isUnique": true,
        "keyDirections": ["ASC", "DESC"], "mysqlOrderContext": {"version": "8.4.6", "engine": "InnoDB"}
    }))
    .unwrap();
    ordered.columns[1].is_primary_key = true;
    ordered.columns[1].is_nullable = false;
    ordered.primary_key_columns = Some(vec!["label".into(), "id".into()]);
    assert_eq!(validate::new_dependencies(&ordered).unwrap().unique_keys[0].columns, ["label", "id"]);
    let sql = plan(&t, &create(ordered.clone())).unwrap().sql;
    assert!(sql.contains("PRIMARY KEY (`label`, `id`)"), "{sql}");
    assert!(sql.contains("UNIQUE INDEX `by_id` (`id`, `label` DESC)"), "{sql}");
    assert_eq!(sql.matches("`by_id`").count(), 1);
    ordered.indexes[1].key_directions.as_mut().unwrap().pop();
    assert!(plan(&t, &create(ordered)).is_err());

    let plain = super::super::build_create_table_sql(options.clone());
    assert_eq!(plain.statements.len(), 3);
    assert!(!plain.statements[0].contains("PARTITION BY"));
    let mut text = options.clone();
    text.columns[0].data_type = "BIGINT UNSIGNED".into();
    text.columns[1].comment = r"a\b'c".into();
    text.columns[1].default_value = r"C:\path".into();
    let sql = plan(&t, &create(text)).unwrap().sql;
    assert!(sql.contains(r"COMMENT 'a\\b''c'"));
    assert!(sql.contains(r"DEFAULT 'C:\\path'"));
    let mut invalid = options.clone();
    invalid.columns[1].data_type = "INT, other INT".into();
    assert!(plan(&t, &create(invalid)).is_err());
    let mut invalid = options.clone();
    invalid.columns[1].data_type = "INT".into();
    invalid.columns[1].default_value = "1, other INT".into();
    assert!(plan(&t, &create(invalid)).is_err());
    let mut invalid = options;
    invalid.indexes[1].columns = vec!["label".into()];
    assert!(plan(&t, &create(invalid)).is_err());
}

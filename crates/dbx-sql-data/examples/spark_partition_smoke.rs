//! Emits production save plans for scripts/verify-spark-paimon-partitions.py.
use dbx_sql_data::data_grid_sql::{prepare_data_grid_save, DataGridSaveStatementOptions};
use serde_json::{json, Value};

fn options(mode: &str) -> DataGridSaveStatementOptions {
    serde_json::from_value(json!({
        "databaseType": "spark",
        "tableMeta": {
            "schema": "default", "tableName": format!("dbx_partition_{mode}"),
            "primaryKeys": ["id", "p"],
            "columns": [
                {"name": "id", "dataType": "bigint", "isNullable": false},
                {"name": "created", "dataType": "date", "isNullable": false},
                {"name": "p", "dataType": if mode == "year" { "int" } else { "date" },
                 "isNullable": false, "extra": format!("dbx:time-partition:{mode}:created")}
            ]
        },
        "columns": ["id", "created", "p"],
        "rows": [], "dirtyRows": [], "deletedRows": [],
        "newRows": [[1, "2024-02-29", null]], "includeDatabaseName": false
    }))
    .unwrap()
}

fn main() {
    let mut cases = Vec::new();
    for (mode, partition, same, moved) in [
        ("day", json!("2024-02-29"), "2024-02-29", "2024-03-01"),
        ("month", json!("2024-02-01"), "2024-02-15", "2024-03-01"),
        ("year", json!(2024), "2024-12-31", "2025-01-01"),
    ] {
        let mut opts = options(mode);
        let insert = prepare_data_grid_save(opts.clone());
        assert_eq!(insert.validation_error, None);
        opts.rows = vec![vec![json!(1), json!("2024-02-29"), partition.clone()]];
        assert!(prepare_data_grid_save(opts.clone()).validation_error.unwrap().contains("duplicates"));
        opts.rows.clear();
        opts.new_rows.push(vec![json!(1), json!("2024-02-29"), Value::Null]);
        assert!(prepare_data_grid_save(opts.clone()).validation_error.unwrap().contains("duplicates"));
        opts.new_rows.clear();
        opts.rows = vec![vec![json!(1), json!("2024-02-29"), partition.clone()]];
        opts.dirty_rows = vec![(0, vec![(1, json!(same))])];
        let update = prepare_data_grid_save(opts.clone());
        assert_eq!(update.validation_error, None);
        opts.dirty_rows = vec![(0, vec![(1, json!(moved))])];
        let rejected = prepare_data_grid_save(opts);
        assert!(rejected.validation_error.unwrap().contains("Cannot move"));
        assert!(rejected.statements.is_empty());
        cases.push(json!({"mode": mode, "partition": partition, "same": same, "insert": insert, "update": update}));
    }
    println!("{}", json!(cases));
}

//! The cells of graph databases in a result, as graphResult.ts and neo4jNodeResult.ts show
//! them: the properties of nodes in columns, and edges and paths as text.

use std::collections::BTreeSet;

use dbx_core::db::QueryResult;
use serde_json::Value;

pub(crate) fn show_cells(result: &mut QueryResult) {
    let graphic = |value: &Value| value.get("__dbx_graph_cell").is_some() || value.get("__dbx_neo4j_node").is_some();
    let width = result.columns.len();
    let spread: Vec<usize> = (0..width).filter(|&column| result.rows.iter().any(|row| is_node(&row[column]))).collect();
    if spread.is_empty() && !result.rows.iter().flatten().any(graphic) {
        return;
    }
    result.column_types.resize(width, "Unknown".into());
    result.column_sortables.resize(width, true);
    let mut left = Vec::new();
    for source in spread {
        // Nodes without properties and other values are seen in the column itself only.
        let whole = result.rows.iter().all(|row| row[source].is_null() || !properties(&row[source]).is_empty());
        if whole {
            left.push(source);
        }
        spread_nodes(result, source);
    }
    for value in result.rows.iter_mut().flatten() {
        if graphic(value)
            && let Some(display) = value.get("display")
        {
            *value = display.clone();
        }
    }
    for column in left.into_iter().rev() {
        result.columns.remove(column);
        result.column_types.remove(column);
        result.column_sortables.remove(column);
        result.rows.iter_mut().for_each(|row| drop(row.remove(column)));
    }
}

fn is_node(value: &Value) -> bool {
    value.get("__dbx_neo4j_node").and_then(Value::as_str) == Some("v1")
}

fn properties(value: &Value) -> &[Value] {
    if !is_node(value) {
        return &[];
    }
    value.get("properties").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// Give each property of the nodes in a column a column at the end.
fn spread_nodes(result: &mut QueryResult, source: usize) {
    let mut names: Vec<String> = Vec::new();
    for property in result.rows.iter().flat_map(|row| properties(&row[source])) {
        if let Some(name) = property["name"].as_str()
            && !names.iter().any(|known| known == name)
        {
            names.push(name.into());
        }
    }
    for name in names {
        let base = format!("{}.{name}", result.columns[source]);
        let mut shown = base.clone();
        let mut suffix = 2;
        while result.columns.contains(&shown) {
            shown = format!("{base} ({suffix})");
            suffix += 1;
        }
        let mut types = BTreeSet::new();
        for row in &mut result.rows {
            let property = properties(&row[source]).iter().find(|property| property["name"] == *name);
            let value = property.map_or(Value::Null, |property| {
                types.extend(property["type"].as_str().filter(|name| *name != "Null").map(str::to_string));
                property["value"].clone()
            });
            row.push(value);
        }
        result.columns.push(shown);
        result.column_types.push(match types.len() {
            0 => "Null".into(),
            1 => types.pop_first().unwrap_or_default(),
            _ => "Any".into(),
        });
        result.column_sortables.push(true);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn nodes_become_columns_and_edges_text() {
        let node = |name: &str, age: Value| {
            json!({ "__dbx_neo4j_node": "v1", "__dbx_graph_cell": "neo4j-v1", "display": "(:P)", "properties": [
                { "name": "name", "type": "String", "value": name }, { "name": "age", "type": "Integer", "value": age },
            ] })
        };
        let edge = json!({ "__dbx_graph_cell": "neo4j-v1", "kind": "edge", "display": "[:KNOWS]" });
        let bare = json!({ "__dbx_neo4j_node": "v1", "display": "(:Q)", "properties": [] });
        let mut result: QueryResult = serde_json::from_value(json!({
            "columns": ["p", "r", "q", "p.name"], "column_types": ["Node", "Relationship", "Node", "String"],
            "rows": [[node("Ada", json!(36)), edge, bare, "x"], [null, null, null, "y"]],
            "affected_rows": 0, "execution_time_ms": 0,
        }))
        .unwrap();
        show_cells(&mut result);
        assert_eq!(result.columns, ["r", "q", "p.name", "p.name (2)", "p.age"]);
        assert_eq!(result.column_types, ["Relationship", "Node", "String", "String", "Integer"]);
        assert_eq!(
            result.rows,
            [
                vec![json!("[:KNOWS]"), json!("(:Q)"), json!("x"), json!("Ada"), json!(36)],
                vec![Value::Null, Value::Null, json!("y"), Value::Null, Value::Null],
            ]
        );
    }
}

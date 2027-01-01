//! The cells of graph databases in a result, as graphResult.ts and neo4jNodeResult.ts show
//! them: the properties of nodes in columns, and edges and paths as text.

use std::collections::{BTreeSet, HashMap};

use dbx_core::db::QueryResult;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The identity of a node or an edge in its database.
#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Vid {
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) value: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Property {
    /// The tag of NebulaGraph it belongs to.
    #[serde(default)]
    pub(crate) owner: String,
    pub(crate) name: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    /// Text, a boolean or null. Numbers are text, which keeps all their digits.
    pub(crate) value: Value,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Node {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) vid: Option<Vid>,
    #[serde(default)]
    pub(crate) labels: Vec<String>,
    #[serde(default)]
    pub(crate) properties: Vec<Property>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Edge {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) vid: Option<Vid>,
    source: String,
    target: String,
    #[serde(default)]
    pub(crate) source_vid: Option<Vid>,
    #[serde(default)]
    pub(crate) target_vid: Option<Vid>,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) rank: Option<String>,
    #[serde(default)]
    pub(crate) properties: Vec<Property>,
}

/// A piece of the text of a cell. Whole is a cell that is nothing but a node or an edge.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum Part {
    Text(String),
    #[serde(rename_all = "camelCase")]
    Node {
        node_id: String,
        #[serde(default)]
        whole: bool,
    },
    #[serde(rename_all = "camelCase")]
    Edge {
        edge_id: String,
        #[serde(default)]
        path: bool,
        #[serde(default)]
        whole: bool,
    },
}

/// A cell of the result with nodes or edges in it.
#[derive(Serialize)]
struct Cell {
    row: usize,
    column: usize,
    nodes: Vec<String>,
    edges: Vec<String>,
    /// What the driver says it is, such as vertex, edge or path.
    kind: String,
    parts: Vec<Part>,
}

/// A column of the grid that has a property of the nodes in a column of the result.
#[derive(Serialize)]
struct Spread {
    source: usize,
    name: String,
    column: usize,
}

/// The nodes and edges of a result. Its columns and rows are as the database has them; the grid
/// has the properties of nodes in columns of their own.
#[derive(Default, Serialize)]
pub(crate) struct Graph {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    cells: Vec<Cell>,
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
    /// Where the columns of the result are in the grid.
    grid: Vec<Option<usize>>,
    spread: Vec<Spread>,
}

/// How many rows are kept to be shown beside a graph.
const MAX_RECORDS: usize = 300;

/// A cell as a driver describes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Described {
    display: String,
    #[serde(default)]
    kind: String,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    #[serde(default)]
    display_parts: Option<Vec<Part>>,
}

fn merge(known: &mut Vec<Property>, more: Vec<Property>) {
    for property in more {
        match known.iter_mut().find(|other| other.owner == property.owner && other.name == property.name) {
            Some(other) => *other = property,
            None => known.push(property),
        }
    }
}

/// The graph of a result, which has to be as it came, or none when there are no nodes in it.
pub(crate) fn take_graph(result: &mut QueryResult) -> Option<Graph> {
    let mut graph = Graph::default();
    let (mut nodes, mut edges) = (HashMap::new(), HashMap::new());
    for (row, values) in result.rows.iter().enumerate() {
        for (column, value) in values.iter().enumerate() {
            if value.get("__dbx_graph_cell").is_none() {
                continue;
            }
            let Ok(cell) = Described::deserialize(value) else { continue };
            let unique =
                |ids: Vec<&String>| ids.into_iter().cloned().collect::<BTreeSet<_>>().into_iter().collect::<Vec<_>>();
            let parts = cell.display_parts.unwrap_or_else(|| {
                match (cell.kind.as_str(), cell.nodes.first(), cell.edges.first()) {
                    ("vertex", Some(node), _) => vec![Part::Node { node_id: node.id.clone(), whole: true }],
                    ("edge", _, Some(edge)) => vec![Part::Edge { edge_id: edge.id.clone(), path: false, whole: true }],
                    _ => vec![Part::Text(cell.display)],
                }
            });
            // The first is what a click on the cell shows.
            let mut of = Cell {
                row,
                column,
                nodes: unique(cell.nodes.iter().map(|node| &node.id).collect()),
                edges: unique(cell.edges.iter().map(|edge| &edge.id).collect()),
                kind: cell.kind,
                parts,
            };
            if let Some(first) = cell.nodes.first()
                && let Some(at) = of.nodes.iter().position(|id| *id == first.id)
            {
                of.nodes.swap(0, at);
            }
            graph.cells.push(of);
            for node in cell.nodes {
                let at = *nodes.entry(node.id.clone()).or_insert_with(|| {
                    graph.nodes.push(Node { properties: Vec::new(), labels: Vec::new(), ..node.clone() });
                    graph.nodes.len() - 1
                });
                let known = &mut graph.nodes[at];
                known.vid = node.vid.or(known.vid.take());
                for label in node.labels {
                    if !known.labels.contains(&label) {
                        known.labels.push(label);
                    }
                }
                merge(&mut known.properties, node.properties);
            }
            for edge in cell.edges {
                let at = *edges.entry(edge.id.clone()).or_insert_with(|| {
                    graph.edges.push(Edge { properties: Vec::new(), ..edge.clone() });
                    graph.edges.len() - 1
                });
                let known = &mut graph.edges[at];
                known.source_vid = edge.source_vid.or(known.source_vid.take());
                known.target_vid = edge.target_vid.or(known.target_vid.take());
                known.rank = edge.rank.or(known.rank.take());
                merge(&mut known.properties, edge.properties);
            }
        }
    }
    if graph.nodes.is_empty() {
        return None;
    }
    graph.columns = result.columns.clone();
    let shown = |value: &Value| value.get("display").filter(|_| value.is_object()).unwrap_or(value).clone();
    graph.rows = result.rows.iter().take(MAX_RECORDS).map(|row| row.iter().map(shown).collect()).collect();
    Some(graph)
}

/// Make the cells of the result ones that a grid can show, and return the graph they are of.
pub(crate) fn show_cells(result: &mut QueryResult) -> Option<Graph> {
    let mut graph = take_graph(result);
    let graphic = |value: &Value| value.get("__dbx_graph_cell").is_some() || value.get("__dbx_neo4j_node").is_some();
    let width = result.columns.len();
    let spread: Vec<usize> = (0..width).filter(|&column| result.rows.iter().any(|row| is_node(&row[column]))).collect();
    if spread.is_empty() && !result.rows.iter().flatten().any(graphic) {
        return graph;
    }
    result.column_types.resize(width, "Unknown".into());
    result.column_sortables.resize(width, true);
    let mut left = Vec::new();
    let mut placed = Vec::new();
    for source in spread {
        // Nodes without properties and other values are seen in the column itself only.
        let whole = result.rows.iter().all(|row| row[source].is_null() || !properties(&row[source]).is_empty());
        if whole {
            left.push(source);
        }
        placed.extend(spread_nodes(result, source));
    }
    if let Some(graph) = &mut graph {
        let after = |column: usize| column - left.iter().filter(|gone| **gone < column).count();
        graph.grid = (0..width).map(|column| (!left.contains(&column)).then(|| after(column))).collect();
        graph.spread = placed.into_iter().map(|of| Spread { column: after(of.column), ..of }).collect();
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
    graph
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
fn spread_nodes(result: &mut QueryResult, source: usize) -> Vec<Spread> {
    let mut placed = Vec::new();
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
        placed.push(Spread { source, name, column: result.columns.len() - 1 });
    }
    placed
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_result_has_a_graph_of_all_its_cells() {
        let node = |id: &str, properties: Value| json!({"id": id, "vid": {"type": "string", "value": id}, "labels": ["P"], "properties": properties});
        let name = json!([{"owner": "", "name": "name", "type": "string", "value": "Ada"}]);
        let edge = json!({"id": "r", "source": "a", "target": "b", "type": "KNOWS", "properties": []});
        let vertex = json!({"__dbx_neo4j_node": "v1", "__dbx_graph_cell": "neo4j-v1", "kind": "vertex", "display": "(:P)",
            "nodes": [node("a", name)], "edges": [], "properties": [{"name": "name", "type": "String", "value": "Ada"}]});
        let bare = |id: &str| json!({"id": id, "labels": []});
        let relation = json!({"__dbx_graph_cell": "neo4j-v1", "kind": "edge", "display": "[:KNOWS]", "nodes": [bare("b"), bare("a")], "edges": [edge]});
        let mut result: QueryResult = serde_json::from_value(json!({
            "columns": ["n", "r", "c"], "rows": [[vertex, relation, 7]], "affected_rows": 0, "execution_time_ms": 0,
        }))
        .unwrap();
        let graph = serde_json::to_value(show_cells(&mut result).unwrap()).unwrap();
        assert_eq!(result.columns, ["r", "c", "n.name"]);
        assert_eq!(graph["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(graph["nodes"][0]["properties"][0]["value"], "Ada"); // the later node has none
        assert_eq!(graph["rows"], json!([["(:P)", "[:KNOWS]", 7]]));
        assert_eq!(graph["grid"], json!([null, 0, 1]));
        assert_eq!(graph["spread"], json!([{"source": 0, "name": "name", "column": 2}]));
        assert_eq!(graph["cells"][1]["nodes"], json!(["b", "a"]));
        assert_eq!(graph["cells"][1]["parts"], json!([{"edgeId": "r", "path": false, "whole": true}]));
        assert_eq!(graph["cells"][1]["kind"], "edge");
    }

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

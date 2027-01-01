//! What is done with the graph of a result beyond showing it: reading what is around a node and
//! changing a property, as neo4jGraph.ts and nebulaGraph.ts of the web client do.

use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::graph::{Edge, Graph, Node, Part, Property, Vid, take_graph};
use crate::query::{query_error, statement_error};
use crate::session::{Session, Target};

/// How many rows are read of what is around a node.
const NEIGHBORS: usize = 200;

#[derive(Deserialize)]
pub(crate) struct ExpandRequest {
    #[serde(flatten)]
    target: Target,
    node: Node,
}

/// A property of a node or an edge, and what it becomes.
#[derive(Deserialize)]
pub(crate) struct PropertyChange {
    #[serde(flatten)]
    target: Target,
    #[serde(default)]
    node: Option<Node>,
    #[serde(default)]
    edge: Option<Edge>,
    property: Property,
    value: Value,
    /// The cells of the result the node or edge is in, to be written again.
    #[serde(default)]
    cells: Vec<CellParts>,
}

#[derive(Deserialize)]
pub(crate) struct CellParts {
    parts: Vec<Part>,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
}

#[derive(Serialize)]
pub(crate) struct PropertyPlan {
    sql: String,
}

#[derive(Serialize)]
pub(crate) struct PropertyChanged {
    value: Value,
    /// The text of each of the cells, or none where it is not known.
    cells: Vec<Option<String>>,
}

const CONFLICT: &str = "The property changed in the database. Refresh the result and retry.";

impl Session {
    pub(crate) fn expand_graph(&self, request: ExpandRequest) -> Result<Graph, String> {
        let language = Language::of(&self.database_type(&request.target.connection_id)?)?;
        let sql = language.expand(&request.node)?;
        let mut result = self.read_graph(request.target, sql, NEIGHBORS)?;
        Ok(take_graph(&mut result).unwrap_or_default())
    }

    pub(crate) fn plan_property(&self, change: PropertyChange) -> Result<PropertyPlan, String> {
        let language = Language::of(&self.database_type(&change.target.connection_id)?)?;
        Ok(PropertyPlan { sql: language.update(&change)? })
    }

    /// Change a property, unless somebody else has changed it since it was read.
    pub(crate) fn change_property(&self, change: PropertyChange) -> Result<PropertyChanged, String> {
        let language = Language::of(&self.database_type(&change.target.connection_id)?)?;
        let sql = language.update(&change)?;
        let PropertyChange { target, node, edge, property, value, mut cells } = change;
        let result = self.read_graph(target, sql, 1)?;
        let stored = stored_value(&result.rows, &property)?;
        // A condition that did not hold may still answer with what is stored.
        if !language.same(&property.kind, &stored, &value) {
            return Err(CONFLICT.into());
        }
        let id = node.map(|node| node.id).or(edge.map(|edge| edge.id)).unwrap_or_default();
        let change = |properties: &mut Vec<Property>| {
            for known in properties {
                if known.owner == property.owner && known.name == property.name {
                    known.value = stored.clone();
                }
            }
        };
        for cell in &mut cells {
            cell.nodes.iter_mut().filter(|node| node.id == id).for_each(|node| change(&mut node.properties));
            cell.edges.iter_mut().filter(|edge| edge.id == id).for_each(|edge| change(&mut edge.properties));
        }
        let cells = cells.iter().map(|cell| language.text(cell)).collect();
        Ok(PropertyChanged { value: stored, cells })
    }

    fn read_graph(&self, target: Target, sql: String, rows: usize) -> Result<dbx_core::db::QueryResult, String> {
        self.run(move |state| async move {
            let options = QueryExecutionOptions { max_rows: Some(rows), ..Default::default() };
            let results = execute_multi_core_with_options_for_client_typed(
                &state,
                &target.connection_id,
                &target.database,
                &sql,
                target.schema.as_deref(),
                None,
                options,
            )
            .await
            .map_err(query_error)?;
            let item = results.into_iter().next().ok_or("The statement returned no result")?;
            if item.execution_error { Err(statement_error(&item)) } else { Ok(item.result) }
        })
    }
}

fn stored_value(rows: &[Vec<Value>], property: &Property) -> Result<Value, String> {
    let [row] = rows else { return Err(CONFLICT.into()) };
    let value = row.first().filter(|value| !value.is_null()).ok_or(CONFLICT)?;
    let text = value.as_str().map_or_else(|| value.to_string(), str::to_string);
    match property.kind.as_str() {
        "bool" => text.parse().map(Value::Bool).map_err(|_| "Invalid boolean property returned by the database".into()),
        _ => Ok(Value::String(text)),
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Language {
    Cypher,
    Ngql,
}

impl Language {
    fn of(kind: &DatabaseType) -> Result<Self, String> {
        match kind {
            DatabaseType::Neo4j => Ok(Self::Cypher),
            DatabaseType::Nebula => Ok(Self::Ngql),
            _ => Err("Graph editing is unavailable for this connection.".into()),
        }
    }

    fn name(self, name: &str) -> Result<String, String> {
        if name.is_empty() || name.chars().any(char::is_control) {
            return Err(format!("Invalid identifier: {name:?}"));
        }
        let name = name.replace('\\', "\\\\");
        Ok(match self {
            Self::Cypher => format!("`{}`", name.replace('`', "``")),
            Self::Ngql => format!("`{}`", name.replace('`', "\\`")),
        })
    }

    fn vid(self, vid: Option<&Vid>) -> Result<String, String> {
        match vid {
            Some(vid) if vid.kind == "string" => Ok(json_text(&vid.value)),
            Some(vid) if vid.kind == "int" => integer(&vid.value),
            _ => Err("Missing vertex ID".into()),
        }
    }

    fn value(self, kind: &str, value: &Value) -> Result<String, String> {
        match (kind, value) {
            ("string", Value::String(text)) => Ok(json_text(text)),
            ("bool", Value::Bool(on)) => Ok(on.to_string()),
            ("int", Value::String(text)) => integer(text),
            ("float", Value::String(text)) if is_float(text) => {
                Ok(if self == Self::Cypher { format!("toFloat({})", json_text(text)) } else { text.clone() })
            }
            _ => Err("Invalid value for this property type".into()),
        }
    }

    fn expand(self, node: &Node) -> Result<String, String> {
        Ok(match self {
            Self::Cypher => format!(
                "MATCH (n) WHERE {} OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT {NEIGHBORS}",
                identity("n", node.vid.as_ref())?
            ),
            Self::Ngql => format!(
                "GET SUBGRAPH WITH PROP 1 STEPS FROM {} YIELD VERTICES AS nodes, EDGES AS relationships",
                self.vid(node.vid.as_ref())?
            ),
        })
    }

    fn update(self, change: &PropertyChange) -> Result<String, String> {
        let property = &change.property;
        let (name, next) = (self.name(&property.name)?, self.value(&property.kind, &change.value)?);
        let before = self.value(&property.kind, &property.value)?;
        if self == Self::Cypher {
            return cypher_update(change, &name, &before, &next);
        }
        let place = match (&change.node, &change.edge) {
            (Some(node), _) if node.labels.contains(&property.owner) => {
                format!("VERTEX ON {} {}", self.name(&property.owner)?, self.vid(node.vid.as_ref())?)
            }
            (None, Some(edge)) if property.owner.is_empty() => {
                let rank = integer(edge.rank.as_deref().unwrap_or_default())?;
                let (from, to) = (self.vid(edge.source_vid.as_ref())?, self.vid(edge.target_vid.as_ref())?);
                format!("EDGE ON {} {from} -> {to}@{rank}", self.name(&edge.kind)?)
            }
            _ => return Err("The property has no tag or edge".into()),
        };
        Ok(format!("UPDATE {place} SET {name} = {next} WHEN {name} == {before} YIELD {name} AS dbx_value"))
    }

    fn same(self, kind: &str, stored: &Value, wanted: &Value) -> bool {
        match (kind, stored.as_str(), wanted.as_str()) {
            ("int", Some(stored), Some(wanted)) => {
                matches!((stored.parse::<i64>(), wanted.parse::<i64>()), (Ok(a), Ok(b)) if a == b)
            }
            ("float", Some(stored), Some(wanted)) => match (stored.parse::<f64>(), wanted.parse::<f64>()) {
                // A float of NebulaGraph has single precision and comes back as a double.
                (Ok(a), Ok(b)) if self == Self::Ngql => a.is_finite() && a as f32 == b as f32,
                (Ok(a), Ok(b)) => a.is_finite() && a == b,
                _ => false,
            },
            _ => stored == wanted,
        }
    }

    /// The text of a cell, whose parts are text and nodes and edges.
    fn text(self, cell: &CellParts) -> Option<String> {
        let mut text = String::new();
        for part in &cell.parts {
            match part {
                Part::Text(part) => text += part,
                Part::Node { node_id, whole } => {
                    let node = cell.nodes.iter().find(|node| node.id == *node_id)?;
                    text += &match self {
                        Self::Ngql => ngql_node(node)?,
                        Self::Cypher if *whole => cypher_node(node),
                        Self::Cypher => format!(
                            r#"{{"elementId":{},"labels":{},"properties":{}}}"#,
                            json_text(&node.vid.as_ref()?.value),
                            serde_json::to_string(&node.labels).ok()?,
                            properties_json(&node.properties)
                        ),
                    };
                }
                Part::Edge { edge_id, path, whole } => {
                    let edge = cell.edges.iter().find(|edge| edge.id == *edge_id)?;
                    text += &match self {
                        Self::Ngql => ngql_edge(edge, *path)?,
                        Self::Cypher if *whole => format!("[:{}{}]", edge.kind, shown_properties(&edge.properties)),
                        Self::Cypher => format!(
                            r#"{{"elementId":{},"endElementId":{},"properties":{},"startElementId":{},"type":{}}}"#,
                            json_text(&edge.vid.as_ref()?.value),
                            json_text(&edge.target_vid.as_ref()?.value),
                            properties_json(&edge.properties),
                            json_text(&edge.source_vid.as_ref()?.value),
                            json_text(&edge.kind)
                        ),
                    };
                }
            }
        }
        Some(text)
    }
}

fn json_text(text: &str) -> String {
    Value::from(text).to_string()
}

fn integer(text: &str) -> Result<String, String> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let plain = !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit());
    if plain && (digits == "0" || !digits.starts_with('0')) && text.parse::<i64>().is_ok() {
        Ok(text.into())
    } else {
        Err("Invalid integer".into())
    }
}

fn is_float(text: &str) -> bool {
    let number = text.bytes().all(|byte| byte.is_ascii_digit() || b".eE+-".contains(&byte));
    number && !text.starts_with('+') && text.parse::<f64>().is_ok_and(f64::is_finite)
}

fn identity(variable: &str, vid: Option<&Vid>) -> Result<String, String> {
    match vid {
        Some(vid) if vid.kind == "neo4j-id" => Ok(format!("id({variable}) = {}", integer(&vid.value)?)),
        Some(vid) if vid.kind == "neo4j-element-id" && !vid.value.is_empty() => {
            Ok(format!("elementId({variable}) = {}", json_text(&vid.value)))
        }
        _ => Err("Missing Neo4j entity identity".into()),
    }
}

fn cypher_update(change: &PropertyChange, name: &str, before: &str, next: &str) -> Result<String, String> {
    if !change.property.owner.is_empty() {
        return Err("Neo4j properties have no tag".into());
    }
    let (variable, pattern, identity) = match (&change.node, &change.edge) {
        (Some(node), _) => {
            let labels = node.labels.iter().map(|label| Ok(format!(":{}", Language::Cypher.name(label)?)));
            let labels = labels.collect::<Result<String, String>>()?;
            ("n", format!("(n{labels})"), identity("n", node.vid.as_ref())?)
        }
        (None, Some(edge)) => {
            let ends = [("r", &edge.vid), ("s", &edge.source_vid), ("t", &edge.target_vid)];
            let ends = ends.iter().map(|(variable, vid)| identity(variable, vid.as_ref()));
            let pattern = format!("(s)-[r:{}]->(t)", Language::Cypher.name(&edge.kind)?);
            ("r", pattern, ends.collect::<Result<Vec<_>, _>>()?.join(" AND "))
        }
        _ => return Err("Missing Neo4j entity identity".into()),
    };
    let target = format!("{variable}.{name}");
    // The first SET locks the node before the stored value is compared.
    Ok(format!(
        "MATCH {pattern} WHERE {identity} SET {target} = {target} WITH {variable} WHERE {target} = {before} \
         SET {target} = {next} RETURN {target} AS dbx_value"
    ))
}

fn properties_json(properties: &[Property]) -> String {
    let mut sorted: Vec<_> = properties.iter().collect();
    sorted.sort_by(|a, b| a.name.cmp(&b.name));
    let values = sorted.into_iter().map(|property| {
        let text = property.value.as_str().unwrap_or_default();
        // Numbers, lists and maps are text that is JSON already, or the bytes of an old driver.
        let parsed = || serde_json::from_str::<Value>(text).ok();
        let written = match property.kind.as_str() {
            "int" | "float" => parsed().is_some_and(|value| value.is_number()),
            "List" => parsed().is_some_and(|value| value.is_array()),
            "Map" => parsed().is_some_and(|value| value.is_object()),
            _ => false,
        };
        let value = if written { text.to_string() } else { property.value.to_string() };
        format!("{}:{value}", json_text(&property.name))
    });
    format!("{{{}}}", values.collect::<Vec<_>>().join(","))
}

fn shown_properties(properties: &[Property]) -> String {
    if properties.is_empty() { String::new() } else { format!(" {}", properties_json(properties)) }
}

fn cypher_node(node: &Node) -> String {
    let labels: String = node.labels.iter().map(|label| format!(":{label}")).collect();
    format!("({labels}{})", shown_properties(&node.properties))
}

fn ngql_properties<'a>(properties: impl Iterator<Item = &'a Property>) -> String {
    let shown = properties.map(|property| {
        let value = match &property.value {
            Value::Null => "NULL".into(),
            Value::String(text) if property.kind != "string" => text.clone(),
            value => value.to_string(),
        };
        format!("{}: {value}", property.name)
    });
    shown.collect::<Vec<_>>().join(", ")
}

fn ngql_node(node: &Node) -> Option<String> {
    let tags = node.labels.iter().map(|label| {
        format!(" :{label}{{{}}}", ngql_properties(node.properties.iter().filter(|property| property.owner == *label)))
    });
    Some(format!("({}{})", Language::Ngql.vid(node.vid.as_ref()).ok()?, tags.collect::<String>()))
}

fn ngql_edge(edge: &Edge, path: bool) -> Option<String> {
    let (rank, properties) = (edge.rank.as_deref().unwrap_or_default(), ngql_properties(edge.properties.iter()));
    if path {
        return Some(format!("[:{}@{rank} {{{properties}}}]", edge.kind));
    }
    let (from, to) =
        (Language::Ngql.vid(edge.source_vid.as_ref()).ok()?, Language::Ngql.vid(edge.target_vid.as_ref()).ok()?);
    Some(format!("[:{} {from}->{to} @{rank} {{{properties}}}]", edge.kind))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn change(fields: Value) -> PropertyChange {
        let mut request = json!({"connectionId": "c", "database": "d", "value": "9007199254740994",
            "property": {"owner": "", "name": "age", "type": "int", "value": "9007199254740993"}});
        request.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        serde_json::from_value(request).unwrap()
    }

    fn person() -> Value {
        json!({"id": "n", "vid": {"type": "neo4j-element-id", "value": "4:sample:1"}, "labels": ["Person"],
            "properties": [{"owner": "", "name": "age", "type": "int", "value": "9007199254740993"}]})
    }

    fn knows() -> Value {
        json!({"id": "r", "vid": {"type": "neo4j-element-id", "value": "5:sample:1"}, "source": "n", "target": "m",
            "sourceVid": {"type": "neo4j-element-id", "value": "4:sample:1"},
            "targetVid": {"type": "neo4j-element-id", "value": "4:sample:2"}, "type": "KNOWS",
            "properties": [{"owner": "", "name": "active", "type": "bool", "value": true}]})
    }

    fn player() -> Value {
        json!({"id": "n", "vid": {"type": "string", "value": "a\"b"}, "labels": ["Person"],
            "properties": [{"owner": "Person", "name": "age", "type": "int", "value": "21"}]})
    }

    fn works() -> Value {
        json!({"id": "e", "source": "n", "target": "m", "sourceVid": {"type": "string", "value": "a\"b"},
            "targetVid": {"type": "string", "value": "company"}, "type": "WORK_IN", "rank": "-2",
            "properties": [{"owner": "", "name": "active", "type": "bool", "value": true}]})
    }

    #[test]
    fn cypher_changes_a_property_that_nobody_else_changed() {
        let sql = Language::Cypher.update(&change(json!({"node": person()}))).unwrap();
        assert_eq!(
            sql,
            "MATCH (n:`Person`) WHERE elementId(n) = \"4:sample:1\" SET n.`age` = n.`age` WITH n WHERE n.`age` = 9007199254740993 \
             SET n.`age` = 9007199254740994 RETURN n.`age` AS dbx_value"
        );
        let active = json!({"edge": knows(), "property": {"owner": "", "name": "active", "type": "bool", "value": true}, "value": false});
        let sql = Language::Cypher.update(&change(active)).unwrap();
        assert!(sql.contains(
            "elementId(r) = \"5:sample:1\" AND elementId(s) = \"4:sample:1\" AND elementId(t) = \"4:sample:2\""
        ));
        let odd = json!({"node": person(), "property": {"owner": "", "name": "odd`key", "type": "string", "value": "before"}, "value": "after\"\\\n"});
        assert!(Language::Cypher.update(&change(odd)).unwrap().contains(r#"SET n.`odd``key` = "after\"\\\n""#));
        let float = json!({"node": person(), "property": {"owner": "", "name": "weight", "type": "float", "value": "1.5"}, "value": "2"});
        assert!(Language::Cypher.update(&change(float)).unwrap().contains("SET n.`weight` = toFloat(\"2\")"));
        for value in ["1; DELETE n", "9223372036854775808", "1.5", "", "-", "007"] {
            assert!(Language::Cypher.update(&change(json!({"node": person(), "value": value}))).is_err(), "{value}");
        }
    }

    #[test]
    fn ngql_changes_a_property_when_it_is_as_it_was() {
        let age = json!({"owner": "Person", "name": "age", "type": "int", "value": "21"});
        let sql = Language::Ngql.update(&change(json!({"node": player(), "property": age, "value": "22"}))).unwrap();
        assert_eq!(sql, r#"UPDATE VERTEX ON `Person` "a\"b" SET `age` = 22 WHEN `age` == 21 YIELD `age` AS dbx_value"#);
        let active = json!({"owner": "", "name": "active", "type": "bool", "value": true});
        let sql = Language::Ngql.update(&change(json!({"edge": works(), "property": active, "value": false}))).unwrap();
        assert_eq!(
            sql,
            r#"UPDATE EDGE ON `WORK_IN` "a\"b" -> "company"@-2 SET `active` = false WHEN `active` == true YIELD `active` AS dbx_value"#
        );
        let other = json!({"owner": "Other", "name": "age", "type": "int", "value": "21"});
        assert!(Language::Ngql.update(&change(json!({"node": player(), "property": other, "value": "1"}))).is_err());
    }

    #[test]
    fn what_is_around_a_node_is_read_by_its_identity() {
        let mut node: Node = serde_json::from_value(person()).unwrap();
        node.vid = Some(serde_json::from_value(json!({"type": "neo4j-id", "value": "12"})).unwrap());
        let sql = "MATCH (n) WHERE id(n) = 12 OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT 200";
        assert_eq!(Language::Cypher.expand(&node).unwrap(), sql);
        node.vid = None;
        assert!(Language::Cypher.expand(&node).is_err());
        let player: Node = serde_json::from_value(player()).unwrap();
        assert!(Language::Ngql.expand(&player).unwrap().starts_with(r#"GET SUBGRAPH WITH PROP 1 STEPS FROM "a\"b" "#));
    }

    #[test]
    fn stored_values_are_compared_as_their_type() {
        for (language, kind, stored, wanted, same) in [
            (Language::Ngql, "int", json!("0"), json!("-0"), true),
            (Language::Cypher, "int", json!("9007199254740993"), json!("9007199254740992"), false),
            (Language::Ngql, "float", json!("3.1500000948905659"), json!("3.15"), true),
            (Language::Cypher, "float", json!("3.1500000948905659"), json!("3.15"), false),
            (Language::Cypher, "float", json!("1e-06"), json!("0.000001"), true),
            (Language::Ngql, "float", json!("NaN"), json!("NaN"), false),
            (Language::Ngql, "bool", json!(true), json!(false), false),
            (Language::Ngql, "string", json!("new"), json!("new"), true),
        ] {
            assert_eq!(language.same(kind, &stored, &wanted), same, "{kind} {stored} {wanted}");
        }
        let age: Property =
            serde_json::from_value(json!({"owner": "", "name": "a", "type": "bool", "value": true})).unwrap();
        assert_eq!(stored_value(&[vec![json!("false")]], &age), Ok(json!(false)));
        assert_eq!(stored_value(&[], &age), Err(CONFLICT.into()));
        assert!(stored_value(&[vec![json!("unexpected")]], &age).is_err());
    }

    #[test]
    fn cells_are_written_again_with_their_nodes_and_edges() {
        let cell = |parts: Value, node: Value, edge: Value| -> CellParts {
            serde_json::from_value(json!({"parts": parts, "nodes": [node], "edges": [edge]})).unwrap()
        };
        let nested = cell(
            json!([r#"{"count":9007199254740997,"node":"#, {"nodeId": "n"}, r#","edge":"#, {"edgeId": "r"}, "}"]),
            person(),
            knows(),
        );
        assert_eq!(
            Language::Cypher.text(&nested).unwrap(),
            r#"{"count":9007199254740997,"node":{"elementId":"4:sample:1","labels":["Person"],"properties":{"age":9007199254740993}},"edge":{"elementId":"5:sample:1","endElementId":"4:sample:2","properties":{"active":true},"startElementId":"4:sample:1","type":"KNOWS"}}"#
        );
        let whole = cell(json!([{"nodeId": "n", "whole": true}, {"edgeId": "r", "whole": true}]), person(), knows());
        assert_eq!(
            Language::Cypher.text(&whole).unwrap(),
            r#"(:Person {"age":9007199254740993})[:KNOWS {"active":true}]"#
        );
        let path = cell(
            json!(["<", {"nodeId": "n"}, "-", {"edgeId": "e", "path": true}, "->", {"edgeId": "e"}, ">"]),
            player(),
            works(),
        );
        assert_eq!(
            Language::Ngql.text(&path).unwrap(),
            r#"<("a\"b" :Person{age: 21})-[:WORK_IN@-2 {active: true}]->[:WORK_IN "a\"b"->"company" @-2 {active: true}]>"#
        );
        let bytes: Vec<Property> = serde_json::from_value(json!([
            {"owner": "", "name": "name", "type": "string", "value": "a"}, {"owner": "", "name": "bytes", "type": "List", "value": "\u{0}binary\"\\text"},
            {"owner": "", "name": "list", "type": "List", "value": "[\"0\",\"34\"]"},
        ]))
        .unwrap();
        assert_eq!(properties_json(&bytes), r#"{"bytes":"\u0000binary\"\\text","list":["0","34"],"name":"a"}"#);
    }
}

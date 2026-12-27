//! Structured execution plan summary and rendering for MCP `dbx_explain_query`.
//!
//! DBX's core estimated-plan pipeline (`dbx_core::query::plugin_plan`) owns
//! dialect detection, safe SQL generation (`analyze` is never set), acquisition,
//! and payload bounds. This module normalizes the returned raw plan into a
//! concise, dialect-independent summary alongside the lossless `raw_plan` so MCP
//! clients do not have to parse dialect-specific EXPLAIN text themselves.

use std::collections::HashSet;

use dbx_core::query::plugin_plan::{PluginPlanResult, PLUGIN_PLAN_MODE_ESTIMATED};
use dbx_core::query_execution_sql::EstimatedPlanFormat;
use serde::Serialize;
use serde_json::{json, Value};

/// Bound on the normalized node list returned in `summary.nodes`.
const MAX_SUMMARY_NODES: usize = 64;

/// Bound on the raw plan section embedded in the Markdown `content` text block.
/// `structuredContent.raw_plan` retains the full payload returned by the host.
const MAX_TEXT_PLAN_CHARS: usize = 12_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ExplainPlanNode {
    pub operation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_rows: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ExplainPlanSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_total_cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_rows: Option<f64>,
    pub has_full_scan: bool,
    pub tables: Vec<String>,
    pub indexes: Vec<String>,
    pub operations: Vec<String>,
    pub nodes: Vec<ExplainPlanNode>,
    #[serde(skip_serializing_if = "is_false")]
    pub nodes_truncated: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

struct SummaryCollector {
    total_nodes: usize,
    estimated_total_cost: Option<f64>,
    estimated_rows: Option<f64>,
    has_full_scan: bool,
    tables: Vec<String>,
    seen_tables: HashSet<String>,
    indexes: Vec<String>,
    seen_indexes: HashSet<String>,
    operations: Vec<String>,
    seen_operations: HashSet<String>,
    nodes: Vec<ExplainPlanNode>,
    nodes_truncated: bool,
}

impl SummaryCollector {
    fn new() -> Self {
        Self {
            total_nodes: 0,
            estimated_total_cost: None,
            estimated_rows: None,
            has_full_scan: false,
            tables: Vec::new(),
            seen_tables: HashSet::new(),
            indexes: Vec::new(),
            seen_indexes: HashSet::new(),
            operations: Vec::new(),
            seen_operations: HashSet::new(),
            nodes: Vec::new(),
            nodes_truncated: false,
        }
    }

    fn push_table(&mut self, value: impl Into<String>) {
        let value = value.into();
        let trimmed = value.trim();
        if !trimmed.is_empty() && self.seen_tables.insert(trimmed.to_string()) {
            self.tables.push(trimmed.to_string());
        }
    }

    fn push_index(&mut self, value: impl Into<String>) {
        let value = value.into();
        let trimmed = value.trim();
        if !trimmed.is_empty() && self.seen_indexes.insert(trimmed.to_string()) {
            self.indexes.push(trimmed.to_string());
        }
    }

    fn push_operation(&mut self, value: impl Into<String>) {
        let value = value.into();
        let trimmed = value.trim();
        if !trimmed.is_empty() && self.seen_operations.insert(trimmed.to_string()) {
            self.operations.push(trimmed.to_string());
        }
    }

    fn push_node(&mut self, node: ExplainPlanNode) {
        self.total_nodes += 1;
        self.push_operation(node.operation.clone());
        if let Some(relation) = node.relation.as_deref() {
            self.push_table(relation);
        }
        if let Some(index) = node.index.as_deref() {
            self.push_index(index);
        }
        if self.nodes.len() < MAX_SUMMARY_NODES {
            self.nodes.push(node);
        } else {
            self.nodes_truncated = true;
        }
    }

    fn finish(self) -> ExplainPlanSummary {
        ExplainPlanSummary {
            node_count: (self.total_nodes > 0).then_some(self.total_nodes),
            estimated_total_cost: self.estimated_total_cost,
            estimated_rows: self.estimated_rows,
            has_full_scan: self.has_full_scan,
            tables: self.tables,
            indexes: self.indexes,
            operations: self.operations,
            nodes: self.nodes,
            nodes_truncated: self.nodes_truncated,
        }
    }
}

pub fn summarize_estimated_plan(result: &PluginPlanResult) -> ExplainPlanSummary {
    let mut collector = SummaryCollector::new();
    match result.format {
        EstimatedPlanFormat::Json => summarize_json_plan(&result.db_type, &result.raw_plan, &mut collector),
        EstimatedPlanFormat::Xml => {
            if let Some(xml) = result.raw_plan.as_str() {
                summarize_sqlserver_xml(xml, &mut collector);
            }
        }
        EstimatedPlanFormat::Text => {
            if let Some(text) = result.raw_plan.as_str() {
                summarize_text_plan(text, &mut collector);
            }
        }
    }
    collector.finish()
}

pub fn build_explain_structured_content(
    result: &PluginPlanResult,
    summary: &ExplainPlanSummary,
    database: &str,
    schema: Option<&str>,
) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert("mode".to_string(), json!(PLUGIN_PLAN_MODE_ESTIMATED));
    payload.insert("db_type".to_string(), json!(result.db_type));
    if let Some(version) = result.db_version.as_deref() {
        payload.insert("db_version".to_string(), json!(version));
    }
    payload.insert("database".to_string(), json!(database));
    if let Some(schema) = schema.map(str::trim).filter(|value| !value.is_empty()) {
        payload.insert("schema".to_string(), json!(schema));
    }
    payload.insert("format".to_string(), json!(result.format.as_str()));
    payload.insert("truncated".to_string(), json!(result.truncated));
    payload.insert("warnings".to_string(), json!(result.warnings));
    payload.insert("summary".to_string(), serde_json::to_value(summary).unwrap_or_else(|_| json!({})));
    payload.insert("raw_plan".to_string(), result.raw_plan.clone());
    Value::Object(payload)
}

pub fn format_explain_result_text(
    result: &PluginPlanResult,
    summary: &ExplainPlanSummary,
    database: &str,
    schema: Option<&str>,
) -> String {
    let mut lines = Vec::new();
    let dialect = match result.db_version.as_deref().filter(|v| !v.trim().is_empty()) {
        Some(version) => format!("{} ({version})", result.db_type),
        None => result.db_type.clone(),
    };
    lines.push(format!("Execution plan ({PLUGIN_PLAN_MODE_ESTIMATED}, {dialect}, format={})", result.format.as_str()));
    if !database.is_empty() {
        if let Some(schema) = schema.map(str::trim).filter(|value| !value.is_empty()) {
            lines.push(format!("Target: database={database}, schema={schema}"));
        } else {
            lines.push(format!("Target: database={database}"));
        }
    }
    let mut metrics = Vec::new();
    if let Some(node_count) = summary.node_count {
        metrics.push(format!("nodes={node_count}"));
    }
    if let Some(cost) = summary.estimated_total_cost {
        metrics.push(format!("estimated_cost={cost:.2}"));
    }
    if let Some(rows) = summary.estimated_rows {
        metrics.push(format!("estimated_rows={rows:.0}"));
    }
    metrics.push(format!("full_scan={}", if summary.has_full_scan { "yes" } else { "no" }));
    lines.push(format!("Summary: {}", metrics.join(", ")));
    if !summary.tables.is_empty() {
        lines.push(format!("Tables: {}", summary.tables.join(", ")));
    }
    if !summary.indexes.is_empty() {
        lines.push(format!("Indexes: {}", summary.indexes.join(", ")));
    }
    if !summary.operations.is_empty() {
        lines.push(format!("Operations: {}", summary.operations.join(", ")));
    }
    if result.truncated {
        lines.push("Truncated: true (plan exceeded host limits)".to_string());
    }
    if !result.warnings.is_empty() {
        lines.push(format!("Warnings: {}", result.warnings.join(", ")));
    }

    let rendered_raw = match &result.raw_plan {
        Value::String(text) => text.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    };
    let (snippet, clipped) = clip_chars(&rendered_raw, MAX_TEXT_PLAN_CHARS);
    lines.push(String::new());
    lines.push(snippet);
    if clipped {
        lines.push("... (text output truncated; see structuredContent.raw_plan for full plan)".to_string());
    }
    lines.join("\n")
}

fn clip_chars(input: &str, max_chars: usize) -> (String, bool) {
    let mut chars = input.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    let clipped = chars.next().is_some();
    (prefix, clipped)
}

fn summarize_json_plan(db_type: &str, raw_plan: &Value, collector: &mut SummaryCollector) {
    if db_type == "sqlite" {
        if let Some(rows) = raw_plan.as_array() {
            summarize_sqlite_rows(rows, collector);
            return;
        }
    }
    if let Some(root) = postgres_plan_root(raw_plan) {
        collector.estimated_total_cost = number_field(root, "Total Cost");
        collector.estimated_rows = number_field(root, "Plan Rows");
        walk_postgres_plan(root, collector);
        return;
    }
    if let Some(query_block) = raw_plan.get("query_block") {
        collector.estimated_total_cost = query_block.get("cost_info").and_then(|cost| number_field(cost, "query_cost"));
        walk_mysql_plan(query_block, collector);
        return;
    }
    // Generic JSON plan (e.g. OceanBase Oracle, DB2): extract any recognizable node objects.
    walk_generic_json_plan(raw_plan, collector, 0);
}

fn postgres_plan_root(raw_plan: &Value) -> Option<&Value> {
    if let Some(array) = raw_plan.as_array() {
        return array.first().and_then(|entry| entry.get("Plan"));
    }
    raw_plan.get("Plan")
}

fn walk_postgres_plan(node: &Value, collector: &mut SummaryCollector) {
    let Some(object) = node.as_object() else {
        return;
    };
    let operation = object.get("Node Type").and_then(Value::as_str).unwrap_or("Plan Node").to_string();
    let relation = object.get("Relation Name").and_then(Value::as_str).map(str::to_string);
    let index = object.get("Index Name").and_then(Value::as_str).map(str::to_string);
    let estimated_rows = number_field(node, "Plan Rows");
    let estimated_cost = number_field(node, "Total Cost");
    if operation.eq_ignore_ascii_case("Seq Scan") {
        collector.has_full_scan = true;
    }
    collector.push_node(ExplainPlanNode {
        operation,
        relation,
        index,
        access_type: None,
        estimated_rows,
        estimated_cost,
        detail: object.get("Filter").and_then(Value::as_str).map(|filter| format!("Filter: {filter}")),
    });
    if let Some(children) = object.get("Plans").and_then(Value::as_array) {
        for child in children {
            walk_postgres_plan(child, collector);
        }
    }
}

fn walk_mysql_plan(value: &Value, collector: &mut SummaryCollector) {
    match value {
        Value::Object(object) => {
            if let Some(table) = object.get("table").and_then(Value::as_object) {
                let table_name = table.get("table_name").and_then(Value::as_str).map(str::to_string);
                let access_type = table.get("access_type").and_then(Value::as_str).map(str::to_string);
                let key = table.get("key").and_then(Value::as_str).map(str::to_string);
                let rows = table
                    .get("rows_examined_per_scan")
                    .and_then(as_f64)
                    .or_else(|| table.get("rows_produced_per_join").and_then(as_f64));
                let cost = table.get("cost_info").and_then(|cost| {
                    number_field(cost, "prefix_cost").or_else(|| {
                        match (number_field(cost, "read_cost"), number_field(cost, "eval_cost")) {
                            (Some(read), Some(eval)) => Some(read + eval),
                            (Some(read), None) => Some(read),
                            (None, Some(eval)) => Some(eval),
                            (None, None) => None,
                        }
                    })
                });
                if access_type.as_deref().is_some_and(|kind| kind.eq_ignore_ascii_case("ALL")) {
                    collector.has_full_scan = true;
                }
                if collector.estimated_rows.is_none() {
                    collector.estimated_rows = rows;
                }
                let operation = access_type
                    .as_deref()
                    .map(|kind| format!("table_access:{kind}"))
                    .unwrap_or_else(|| "table_access".to_string());
                collector.push_node(ExplainPlanNode {
                    operation,
                    relation: table_name,
                    index: key,
                    access_type,
                    estimated_rows: rows,
                    estimated_cost: cost,
                    detail: table.get("attached_condition").and_then(Value::as_str).map(str::to_string),
                });
                // Recurse into nested subqueries inside the table object, if any.
                for (k, child) in table {
                    if k != "table_name" && k != "access_type" && k != "key" {
                        walk_mysql_plan(child, collector);
                    }
                }
            }
            for (key, child) in object {
                if key == "table" {
                    continue;
                }
                if matches!(
                    key.as_str(),
                    "ordering_operation" | "grouping_operation" | "duplicates_removal" | "union_result"
                ) {
                    collector.push_operation(key.clone());
                }
                walk_mysql_plan(child, collector);
            }
        }
        Value::Array(items) => {
            for item in items {
                walk_mysql_plan(item, collector);
            }
        }
        _ => {}
    }
}

fn summarize_sqlite_rows(rows: &[Value], collector: &mut SummaryCollector) {
    for row in rows {
        let Some(detail) = row.get("detail").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if detail.is_empty() {
            continue;
        }
        let upper = detail.to_ascii_uppercase();
        let (operation, relation) = if let Some(rest) = strip_prefix_ci(detail, "SCAN ") {
            ("SCAN".to_string(), first_identifier_token(rest))
        } else if let Some(rest) = strip_prefix_ci(detail, "SEARCH ") {
            ("SEARCH".to_string(), first_identifier_token(rest))
        } else {
            (detail.split_whitespace().take(3).collect::<Vec<_>>().join(" "), None)
        };
        let index = extract_sqlite_index_name(detail);
        if operation == "SCAN" && index.is_none() && !upper.contains("SUBQUERY") && !upper.contains("CONSTANT") {
            collector.has_full_scan = true;
        }
        collector.push_node(ExplainPlanNode {
            operation,
            relation,
            index,
            access_type: None,
            estimated_rows: None,
            estimated_cost: None,
            detail: Some(detail.to_string()),
        });
    }
}

fn extract_sqlite_index_name(detail: &str) -> Option<String> {
    let upper = detail.to_ascii_uppercase();
    for marker in ["USING COVERING INDEX ", "USING INDEX ", "USING AUTOMATIC COVERING INDEX "] {
        if let Some(position) = upper.find(marker) {
            let rest = &detail[position + marker.len()..];
            if let Some(token) = first_identifier_token(rest) {
                return Some(token);
            }
        }
    }
    None
}

fn first_identifier_token(input: &str) -> Option<String> {
    let trimmed = input.trim_start();
    // Skip optional `TABLE ` keyword emitted by older SQLite versions ("SCAN TABLE users").
    let trimmed = strip_prefix_ci(trimmed, "TABLE ").map(str::trim_start).unwrap_or(trimmed);
    let token = trimmed
        .split(|ch: char| ch.is_whitespace() || matches!(ch, '(' | ')' | ',' | ';'))
        .next()
        .map(|value| value.trim_matches(|ch| matches!(ch, '"' | '`' | '\'' | '[' | ']')))
        .filter(|value| !value.is_empty())?;
    Some(token.to_string())
}

fn strip_prefix_ci<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    let head = input.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then(|| &input[prefix.len()..])
}

fn summarize_sqlserver_xml(xml: &str, collector: &mut SummaryCollector) {
    collector.estimated_total_cost = extract_xml_attr(xml, "StatementSubTreeCost").and_then(|v| v.parse::<f64>().ok());
    collector.estimated_rows = extract_xml_attr(xml, "StatementEstRows").and_then(|v| v.parse::<f64>().ok());

    let mut cursor = xml;
    while let Some(pos) = cursor.find("<RelOp") {
        let rest = &cursor[pos..];
        let Some(tag_end) = rest.find('>') else {
            break;
        };
        let tag = &rest[..=tag_end];
        let operation = extract_xml_attr(tag, "PhysicalOp").unwrap_or_else(|| "RelOp".to_string());
        let estimated_rows = extract_xml_attr(tag, "EstimateRows").and_then(|v| v.parse::<f64>().ok());
        let estimated_cost = extract_xml_attr(tag, "EstimatedTotalSubtreeCost").and_then(|v| v.parse::<f64>().ok());
        if operation.eq_ignore_ascii_case("Table Scan") || operation.eq_ignore_ascii_case("Clustered Index Scan") {
            collector.has_full_scan = true;
        }
        // Look ahead inside the RelOp body up to the next nested <RelOp or </RelOp> for an <Object ...> tag.
        let after_tag = &rest[tag_end + 1..];
        let next_boundary =
            after_tag.find("<RelOp").into_iter().chain(after_tag.find("</RelOp>")).min().unwrap_or(after_tag.len());
        let scope = &after_tag[..next_boundary];
        let (relation, index) = if let Some(obj_pos) = scope.find("<Object") {
            let obj_rest = &scope[obj_pos..];
            let obj_tag = obj_rest.find('>').map(|end| &obj_rest[..=end]).unwrap_or(obj_rest);
            (
                extract_xml_attr(obj_tag, "Table").map(|v| trim_brackets(&v)),
                extract_xml_attr(obj_tag, "Index").map(|v| trim_brackets(&v)),
            )
        } else {
            (None, None)
        };
        collector.push_node(ExplainPlanNode {
            operation,
            relation,
            index,
            access_type: None,
            estimated_rows,
            estimated_cost,
            detail: None,
        });
        cursor = &rest[tag_end + 1..];
    }
}

fn extract_xml_attr(snippet: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let start = snippet.find(&needle)? + needle.len();
    let end = snippet[start..].find('"')?;
    Some(snippet[start..start + end].to_string())
}

fn trim_brackets(value: &str) -> String {
    value.trim().trim_start_matches('[').trim_end_matches(']').to_string()
}

fn summarize_text_plan(text: &str, collector: &mut SummaryCollector) {
    let upper = text.to_ascii_uppercase();
    if upper.contains("TABLE ACCESS FULL")
        || upper.contains("FULL TABLE SCAN")
        || upper.contains("SEQ SCAN")
        || upper.contains("CSCN2")
    {
        collector.has_full_scan = true;
    }
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.chars().all(|ch| matches!(ch, '-' | '+' | '=' | '|' | ' '))
            || trimmed.starts_with("Plan hash value:")
        {
            continue;
        }
        collector.push_node(ExplainPlanNode {
            operation: trimmed.chars().take(80).collect(),
            relation: None,
            index: None,
            access_type: None,
            estimated_rows: None,
            estimated_cost: None,
            detail: (trimmed.len() > 80).then(|| trimmed.to_string()),
        });
    }
}

fn walk_generic_json_plan(value: &Value, collector: &mut SummaryCollector, depth: usize) {
    if depth > 16 {
        return;
    }
    match value {
        Value::Object(map) => {
            if let Some(op) = map
                .get("OPERATOR")
                .or_else(|| map.get("operator"))
                .or_else(|| map.get("operation"))
                .or_else(|| map.get("Node Type"))
                .and_then(Value::as_str)
            {
                let relation = map
                    .get("NAME")
                    .or_else(|| map.get("object_name"))
                    .or_else(|| map.get("table_name"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let rows = map
                    .get("EST.ROWS")
                    .or_else(|| map.get("estimated_rows"))
                    .or_else(|| map.get("cardinality"))
                    .and_then(as_f64);
                let cost = map.get("COST").or_else(|| map.get("cost")).and_then(as_f64);
                let op_upper = op.to_ascii_uppercase();
                if op_upper.contains("TABLE FULL SCAN")
                    || op_upper.contains("TABLE ACCESS FULL")
                    || op_upper == "TBSCAN"
                {
                    collector.has_full_scan = true;
                }
                if collector.estimated_total_cost.is_none() {
                    collector.estimated_total_cost = cost;
                }
                if collector.estimated_rows.is_none() {
                    collector.estimated_rows = rows;
                }
                collector.push_node(ExplainPlanNode {
                    operation: op.to_string(),
                    relation,
                    index: None,
                    access_type: None,
                    estimated_rows: rows,
                    estimated_cost: cost,
                    detail: None,
                });
            }
            for child in map.values() {
                walk_generic_json_plan(child, collector, depth + 1);
            }
        }
        Value::Array(items) => {
            for item in items {
                walk_generic_json_plan(item, collector, depth + 1);
            }
        }
        _ => {}
    }
}

fn number_field(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(as_f64)
}

fn as_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan_result(db_type: &str, format: EstimatedPlanFormat, raw_plan: Value) -> PluginPlanResult {
        PluginPlanResult {
            db_type: db_type.to_string(),
            db_version: Some("16.2".to_string()),
            format,
            raw_plan,
            truncated: false,
            warnings: Vec::new(),
        }
    }

    #[test]
    fn summarizes_postgres_json_plan() {
        let result = plan_result(
            "postgres",
            EstimatedPlanFormat::Json,
            json!([{
                "Plan": {
                    "Node Type": "Hash Join",
                    "Plan Rows": 42,
                    "Total Cost": 128.5,
                    "Plans": [
                        { "Node Type": "Seq Scan", "Relation Name": "orders", "Plan Rows": 1000, "Total Cost": 45.0 },
                        { "Node Type": "Index Scan", "Relation Name": "users", "Index Name": "users_pkey", "Plan Rows": 10, "Total Cost": 8.2 }
                    ]
                }
            }]),
        );

        let summary = summarize_estimated_plan(&result);
        assert_eq!(summary.node_count, Some(3));
        assert_eq!(summary.estimated_total_cost, Some(128.5));
        assert_eq!(summary.estimated_rows, Some(42.0));
        assert!(summary.has_full_scan);
        assert_eq!(summary.tables, vec!["orders", "users"]);
        assert_eq!(summary.indexes, vec!["users_pkey"]);
        assert_eq!(summary.operations, vec!["Hash Join", "Seq Scan", "Index Scan"]);
    }

    #[test]
    fn summarizes_mysql_json_plan() {
        let result = plan_result(
            "mysql",
            EstimatedPlanFormat::Json,
            json!({
                "query_block": {
                    "cost_info": { "query_cost": "14.25" },
                    "nested_loop": [
                        {
                            "table": {
                                "table_name": "users",
                                "access_type": "ref",
                                "key": "idx_users_email",
                                "rows_examined_per_scan": 1,
                                "cost_info": { "read_cost": "1.00", "eval_cost": "0.10" }
                            }
                        },
                        {
                            "table": {
                                "table_name": "audit_logs",
                                "access_type": "ALL",
                                "rows_examined_per_scan": 500
                            }
                        }
                    ]
                }
            }),
        );

        let summary = summarize_estimated_plan(&result);
        assert_eq!(summary.node_count, Some(2));
        assert_eq!(summary.estimated_total_cost, Some(14.25));
        assert!(summary.has_full_scan);
        assert_eq!(summary.tables, vec!["users", "audit_logs"]);
        assert_eq!(summary.indexes, vec!["idx_users_email"]);
    }

    #[test]
    fn summarizes_sqlite_structured_rows() {
        let result = plan_result(
            "sqlite",
            EstimatedPlanFormat::Json,
            json!([
                { "id": 2, "parent": 0, "notused": 0, "detail": "SCAN users" },
                { "id": 5, "parent": 0, "notused": 0, "detail": "SEARCH orders USING INDEX idx_orders_user (user_id=?)" }
            ]),
        );

        let summary = summarize_estimated_plan(&result);
        assert_eq!(summary.node_count, Some(2));
        assert!(summary.has_full_scan);
        assert_eq!(summary.tables, vec!["users", "orders"]);
        assert_eq!(summary.indexes, vec!["idx_orders_user"]);

        let indexed_only = plan_result(
            "sqlite",
            EstimatedPlanFormat::Json,
            json!([
                { "id": 3, "parent": 0, "notused": 0, "detail": "SEARCH users USING INDEX idx_users_id (id=?)" }
            ]),
        );
        assert!(!summarize_estimated_plan(&indexed_only).has_full_scan);
    }

    #[test]
    fn summarizes_sqlserver_showplan_xml() {
        let xml = r#"<ShowPlanXML><BatchSequence><Batch><Statements><StmtSimple StatementSubTreeCost="0.00657" StatementEstRows="12"><QueryPlan><RelOp PhysicalOp="Table Scan" EstimateRows="12" EstimatedTotalSubtreeCost="0.00657"><TableScan><Object Database="[app]" Schema="[dbo]" Table="[orders]" /></TableScan></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>"#;
        let result = plan_result("sqlserver", EstimatedPlanFormat::Xml, Value::String(xml.to_string()));
        let summary = summarize_estimated_plan(&result);
        assert_eq!(summary.node_count, Some(1));
        assert_eq!(summary.estimated_total_cost, Some(0.00657));
        assert_eq!(summary.estimated_rows, Some(12.0));
        assert!(summary.has_full_scan);
        assert_eq!(summary.tables, vec!["orders"]);
        assert_eq!(summary.operations, vec!["Table Scan"]);
    }

    #[test]
    fn summarizes_oracle_text_plan() {
        let text = "Plan hash value: 123\n-----------------------------------\n| 0 | SELECT STATEMENT |\n| 1 | TABLE ACCESS FULL | USERS |\n-----------------------------------";
        let result = plan_result("oracle", EstimatedPlanFormat::Text, Value::String(text.to_string()));
        let summary = summarize_estimated_plan(&result);
        assert_eq!(summary.node_count, Some(2));
        assert!(summary.has_full_scan);
        let rendered = format_explain_result_text(&result, &summary, "ORCL", Some("APP"));
        assert!(rendered.contains("full_scan=yes"));
        assert!(rendered.contains("TABLE ACCESS FULL"));
    }
}

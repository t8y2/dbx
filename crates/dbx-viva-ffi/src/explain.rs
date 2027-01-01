//! Reading the plan of a statement.
//!
//! dbx-core writes the EXPLAIN and decides what may be explained. It has no reader for
//! the plans, so this follows explainExecution.ts and explainPlan.ts of the web client.
//! Dameng, Db2 and Xugu have readers of their own there that are still missing here.

use dbx_core::agent_explain::get_agent_explain_info_core_with_execution_id;
use dbx_core::connection::{AppState, task_client_session_id};
use dbx_core::db::QueryResult;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{
    ExecuteMultiResult, QueryExecutionMode, QueryExecutionOptions, execute_multi_core_with_options_for_client_typed,
};
use dbx_core::query_cancel::{RegisteredQuery, RunningTaskMetadata};
use dbx_core::query_execution_sql::{ExplainFormat, ExplainSqlOptions, build_editor_explain_sql};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::explain_readers;
use crate::query::{query_error, statement_error};
use crate::session::{Session, Target};

const SPARK_FAILURE: &str = "Error occurred during query planning:";

#[derive(Deserialize)]
pub(crate) struct ExplainRequest {
    #[serde(flatten)]
    target: Target,
    sql: String,
    /// Runs the statement and measures it, where the database can.
    #[serde(default)]
    analyze: bool,
    /// Names the request for `cancel`.
    #[serde(default)]
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct ExplainId {
    id: String,
}

/// The statement that asks for a plan, or why there is none: unsupported, empty or unsafe.
#[derive(Serialize)]
pub(crate) struct ExplainSql {
    sql: Option<String>,
    reason: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    /// As the server gave it: JSON, laid out, or text.
    raw: String,
    json: bool,
    nodes: Vec<PlanNode>,
    error: Option<String>,
    /// The plan as rows, which MySQL has besides.
    table: Option<QueryResult>,
    table_error: Option<String>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanNode {
    pub(crate) title: String,
    pub(crate) node_type: String,
    pub(crate) relation: String,
    pub(crate) index: String,
    pub(crate) cost: String,
    pub(crate) rows: String,
    /// In microseconds.
    pub(crate) estimated_time: String,
    pub(crate) details: Vec<String>,
    pub(crate) children: Vec<PlanNode>,
}

impl Session {
    pub(crate) fn explain_sql(&self, request: ExplainRequest) -> Result<ExplainSql, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        Ok(explain_sql(database_type, &request, None))
    }

    pub(crate) fn explain(&self, request: ExplainRequest) -> Result<Plan, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        self.run(move |state| async move {
            let task =
                RunningTaskMetadata::query(request.target.connection_id.clone(), request.target.database.clone(), None);
            let running = state.running_queries.register_task(request.id.clone(), task);
            let session = task_client_session_id("explain", &request.id);
            let ask = Ask { state: &state, target: &request.target, session: &session, running: &running };
            let plan = read_plan(&ask, database_type, &request).await;
            let database = Some(request.target.database.as_str()).filter(|name| !name.is_empty());
            let _ = state.close_client_session_pool(&request.target.connection_id, database, &session).await;
            plan
        })
    }

    pub(crate) fn cancel_explain(&self, request: ExplainId) -> Result<bool, String> {
        self.run(move |state| async move { Ok(state.running_queries.cancel(&request.id)) })
    }
}

fn explain_sql(database_type: DatabaseType, request: &ExplainRequest, format: Option<ExplainFormat>) -> ExplainSql {
    if !readable(database_type) {
        return ExplainSql { sql: None, reason: Some("unsupported".into()) };
    }
    let analyze = request.analyze && matches!(database_type, DatabaseType::Postgres | DatabaseType::SqlServer);
    let built = build_editor_explain_sql(ExplainSqlOptions {
        database_type: Some(database_type),
        format,
        analyze: analyze.then_some(true),
        sql: request.sql.clone(),
    });
    ExplainSql { sql: built.sql, reason: built.reason }
}

fn readable(database_type: DatabaseType) -> bool {
    use DatabaseType::*;
    matches!(
        database_type,
        Postgres
            | Mysql
            | Goldendb
            | OpenGauss
            | Questdb
            | Doris
            | Spark
            | OceanbaseOracle
            | SqlServer
            | Oracle
            | Sqlite
            | DuckDb
    )
}

/// Runs the statements of one plan, all on a connection of their own.
struct Ask<'a> {
    state: &'a AppState,
    target: &'a Target,
    session: &'a str,
    running: &'a RegisteredQuery,
}

impl Ask<'_> {
    async fn run(&self, sql: &str, execution_mode: QueryExecutionMode) -> Result<QueryResult, String> {
        self.all(sql, execution_mode).await?.into_iter().next().ok_or_else(|| "No explain plan".into())
    }

    async fn all(&self, sql: &str, execution_mode: QueryExecutionMode) -> Result<Vec<QueryResult>, String> {
        let options = QueryExecutionOptions {
            client_session_id: Some(self.session.into()),
            execution_mode,
            ..Default::default()
        };
        let results = execute_multi_core_with_options_for_client_typed(
            self.state,
            &self.target.connection_id,
            &self.target.database,
            sql,
            self.target.schema.as_deref(),
            Some(self.running.token()),
            options,
        )
        .await
        .map_err(query_error)?;
        let read =
            |item: ExecuteMultiResult| if item.execution_error { Err(statement_error(&item)) } else { Ok(item.result) };
        results.into_iter().map(read).collect()
    }
}

async fn read_plan(ask: &Ask<'_>, database_type: DatabaseType, request: &ExplainRequest) -> Result<Plan, String> {
    let sql = |format| {
        let built = explain_sql(database_type, request, format);
        built.sql.ok_or_else(|| built.reason.unwrap_or_default())
    };
    if database_type == DatabaseType::Mysql {
        let table = sql(Some(ExplainFormat::Standard))?;
        return read_mysql(ask, table, sql(None)?).await;
    }
    if database_type == DatabaseType::SqlServer {
        sql(None)?; // which only says whether there is a plan
        return read_sql_server(ask, &request.sql, request.analyze).await;
    }
    if database_type == DatabaseType::Oracle {
        sql(None)?;
        let target = ask.target;
        let raw = get_agent_explain_info_core_with_execution_id(
            ask.state,
            &target.connection_id,
            Some(&target.database),
            target.schema.as_deref(),
            &request.sql,
            Some("explain"),
            None,
            Some(&request.id),
        )
        .await?;
        if raw.is_empty() {
            return Err("No explain plan returned".into());
        }
        return Ok(Plan { nodes: explain_readers::oracle(&raw), raw, ..Plan::default() });
    }
    // The database refuses to write in this mode, whatever a function in the statement
    // tries, and what it did is rolled back.
    let mode = match request.analyze && database_type == DatabaseType::Postgres {
        true => QueryExecutionMode::PostgresReadOnlyTransaction,
        false => QueryExecutionMode::Standard,
    };
    let result = ask.run(&sql(None)?, mode).await?;
    if database_type == DatabaseType::Goldendb {
        return Ok(Plan { table: Some(result), ..Plan::default() });
    }
    Ok(parse(database_type, &result))
}

/// SQL Server gives the plan of what runs while a setting of the session is on. Only the one
/// that measures also runs it.
async fn read_sql_server(ask: &Ask<'_>, sql: &str, analyze: bool) -> Result<Plan, String> {
    let setting = if analyze { "STATISTICS XML" } else { "SHOWPLAN_XML" };
    ask.run(&format!("SET {setting} ON;"), QueryExecutionMode::Simple).await?;
    // The session is closed after this, and the setting with it.
    let results = ask.all(sql, QueryExecutionMode::Simple).await?;
    let mut cells = results.iter().flat_map(|result| &result.rows).flatten().filter_map(Value::as_str);
    let raw =
        cells.find(|cell| cell.contains(explain_readers::SHOWPLAN)).ok_or("SQL Server did not return ShowPlan XML")?;
    Ok(Plan { raw: raw.into(), nodes: explain_readers::sql_server(raw)?, ..Plan::default() })
}

/// Read the rows and the JSON of a MySQL plan. Servers that speak its protocol may have
/// only one of them.
async fn read_mysql(ask: &Ask<'_>, table_sql: String, json_sql: String) -> Result<Plan, String> {
    let mut table = ask.run(&table_sql, QueryExecutionMode::Standard).await;
    let mut has_json = true;
    if let Err(error) = &table
        && let Some(formats) = accepted_formats(error)
    {
        has_json = formats.iter().any(|format| format == "JSON");
        let word = if formats.iter().any(|format| format == "TEXT") { "EXPLAIN FORMAT=TEXT " } else { "EXPLAIN " };
        table =
            ask.run(&table_sql.replacen("EXPLAIN FORMAT=TRADITIONAL ", word, 1), QueryExecutionMode::Standard).await;
    }
    let mut plan = Plan::default();
    match table {
        Ok(table) => plan.table = Some(table),
        Err(error) => plan.table_error = Some(error),
    }
    if ask.running.token().is_cancelled() || !has_json {
        plan.error = plan.table_error.clone();
        return Ok(plan);
    }
    match ask.run(&json_sql, QueryExecutionMode::Standard).await {
        Ok(result) => {
            let Plan { raw, json, nodes, .. } = parse(DatabaseType::Mysql, &result);
            Ok(Plan { raw, json, nodes, ..plan })
        }
        Err(error) => {
            let refused = accepted_formats(&error).is_some() || error.to_lowercase().contains("is not supported now");
            plan.error = (!refused || plan.table.is_none()).then_some(error);
            Ok(plan)
        }
    }
}

/// The formats a server lists when it refuses one: "Valid options are: [TEXT, JSON]".
fn accepted_formats(error: &str) -> Option<Vec<String>> {
    let listed = Regex::new(r"(?is)invalid\s+explain\s+option.*valid\s+options\s+are\s*:\s*\[([^\]]+)\]").unwrap();
    let list = listed.captures(error)?;
    Some(list[1].split(',').map(|format| format.trim().trim_matches(['\'', '"', '`']).to_uppercase()).collect())
}

fn parse(database_type: DatabaseType, result: &QueryResult) -> Plan {
    let lines = || result.rows.iter().map(|row| row.first().and_then(text).unwrap_or_default());
    match database_type {
        DatabaseType::Sqlite => {
            let nodes = explain_readers::sqlite(&result.rows);
            Plan { raw: explain_readers::outline(&nodes, 0), nodes, ..Plan::default() }
        }
        // It draws the plan, next to a column that names it.
        DatabaseType::DuckDb => text_plan(result.rows.iter().filter_map(|row| row.last().and_then(text))),
        DatabaseType::OpenGauss => Plan { nodes: indented(lines()), ..text_plan(lines()) },
        // Spark gives the reason why it has no plan as the plan.
        DatabaseType::Spark if lines().any(|cell| cell.trim_start().starts_with(SPARK_FAILURE)) => {
            Plan { error: Some(lines().collect::<Vec<_>>().join("\n").trim().into()), ..Plan::default() }
        }
        DatabaseType::Questdb | DatabaseType::Doris | DatabaseType::Spark => {
            let nodes = lines().flat_map(|cell| cell.lines().map(line_node).collect::<Vec<_>>());
            Plan { nodes: nodes.filter(|node| !node.title.is_empty()).collect(), ..text_plan(lines()) }
        }
        _ => {
            let cell = match result.rows.first().and_then(|row| row.first()) {
                // OceanBase returns the document line by line.
                Some(Value::String(_)) => {
                    let document = lines().collect::<Vec<_>>().join("\n");
                    serde_json::from_str(&document).unwrap_or(Value::String(document))
                }
                Some(value) => value.clone(),
                None => Value::Null,
            };
            if let Value::String(document) = cell {
                return Plan { raw: document, ..Plan::default() };
            }
            let cell = rounded(cell);
            let nodes = match database_type {
                DatabaseType::Postgres => postgres(&cell),
                DatabaseType::OceanbaseOracle => cell.as_object().map(oceanbase_node).into_iter().collect(),
                _ => mysql(&cell),
            };
            Plan { raw: serde_json::to_string_pretty(&cell).unwrap_or_default(), json: true, nodes, ..Plan::default() }
        }
    }
}

fn text_plan(lines: impl Iterator<Item = String>) -> Plan {
    Plan { raw: lines.collect::<Vec<_>>().join("\n"), ..Plan::default() }
}

/// The document with its numbers as a browser writes them: 13.90 is 13.9 and 0.00 is 0.
fn rounded(value: Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if number.as_i64().is_none() => {
                format!("{float}").parse().map_or(Value::Number(number), Value::Number)
            }
            _ => Value::Number(number),
        },
        Value::Array(items) => items.into_iter().map(rounded).collect(),
        Value::Object(fields) => fields.into_iter().map(|(name, value)| (name, rounded(value))).collect(),
        other => other,
    }
}

fn text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(on) => Some(on.to_string()),
        _ => None,
    }
}

type Fields = Map<String, Value>;

fn field(fields: &Fields, name: &str) -> String {
    fields.get(name).and_then(text).unwrap_or_default()
}

fn list(fields: &Fields, name: &str) -> String {
    let items = fields.get(name).and_then(Value::as_array);
    items.map(|items| items.iter().filter_map(text).collect::<Vec<_>>().join(", ")).unwrap_or_default()
}

fn children<'a>(fields: &'a Fields, name: &str) -> impl Iterator<Item = &'a Fields> {
    fields.get(name).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object)
}

/// A detail with its name, when there is something to tell.
pub(crate) fn detail(name: &str, value: String) -> Option<String> {
    (!value.is_empty()).then(|| format!("{name}: {value}"))
}

pub(crate) fn titled(node_type: &str, relation: &str) -> String {
    if relation.is_empty() { node_type.into() } else { format!("{node_type} on {relation}") }
}

fn postgres(plan: &Value) -> Vec<PlanNode> {
    let roots = plan.as_array().map_or(std::slice::from_ref(plan), Vec::as_slice);
    let read = |root: &Value| {
        let root = root.as_object()?;
        let mut node = postgres_node(root.get("Plan").and_then(Value::as_object).unwrap_or(root));
        // EXPLAIN ANALYZE gives these beside the plan.
        for name in ["Planning Time", "Execution Time"] {
            node.details.extend(detail(name, field(root, name)).map(|time| time + " ms"));
        }
        Some(node)
    };
    roots.iter().filter_map(read).collect()
}

fn postgres_node(plan: &Fields) -> PlanNode {
    let or = |value: String, other: &str| if value.is_empty() { other.to_string() } else { value };
    let mut node_type = or(field(plan, "Node Type"), "Plan");
    if node_type == "ModifyTable" {
        node_type = or(field(plan, "Operation"), "ModifyTable");
    }
    let relation = field(plan, "Relation Name");
    let range = |from: &str, to: &str| match (field(plan, from), field(plan, to)) {
        (from, to) if from.is_empty() || to.is_empty() => String::new(),
        (from, to) => format!("{from}..{to}"),
    };
    let loops = field(plan, "Actual Loops");
    let time = range("Actual Startup Time", "Actual Total Time");
    PlanNode {
        title: titled(&node_type, &relation),
        node_type,
        relation,
        index: field(plan, "Index Name"),
        cost: or(range("Startup Cost", "Total Cost"), &field(plan, "Total Cost")),
        rows: field(plan, "Plan Rows"),
        details: [
            detail("Join", field(plan, "Join Type")),
            detail("Filter", field(plan, "Filter")),
            detail("Sort", list(plan, "Sort Key")),
            // For each loop, as the rows of the plan are.
            detail("Actual Rows", field(plan, "Actual Rows")),
            detail("Actual Loops", loops).filter(|loops| loops != "Actual Loops: 1"),
            detail("Actual Time", time).map(|time| time + " ms"),
        ]
        .into_iter()
        .flatten()
        .collect(),
        children: children(plan, "Plans").map(postgres_node).collect(),
        ..PlanNode::default()
    }
}

fn mysql(plan: &Value) -> Vec<PlanNode> {
    let Some(root) = plan.as_object() else { return Vec::new() };
    vec![mysql_block(root.get("query_block").and_then(Value::as_object).unwrap_or(root), "query_block")]
}

fn mysql_block(block: &Fields, node_type: &str) -> PlanNode {
    let object = |fields: &'_ Fields, name: &str| fields.get(name).and_then(Value::as_object).cloned();
    let mut nodes: Vec<_> = object(block, "table").iter().map(mysql_table).collect();
    nodes.extend(children(block, "nested_loop").map(|item| match object(item, "table") {
        Some(table) => mysql_table(&table),
        None => mysql_block(item, "operation"),
    }));
    for name in [
        "insert_from",
        "ordering_operation",
        "grouping_operation",
        "duplicates_removal",
        "union_result",
        "materialized_from_subquery",
    ] {
        nodes.extend(object(block, name).iter().map(|child| mysql_block(child, name)));
    }
    PlanNode {
        title: node_type.into(),
        node_type: node_type.into(),
        cost: object(block, "cost_info").map(|cost| field(&cost, "query_cost")).unwrap_or_default(),
        details: Some(field(block, "message")).filter(|message| !message.is_empty()).into_iter().collect(),
        children: nodes,
        ..PlanNode::default()
    }
}

fn mysql_table(table: &Fields) -> PlanNode {
    let first = |fields: &Fields, names: &[&str]| {
        names.iter().map(|name| field(fields, name)).find(|value| !value.is_empty()).unwrap_or_default()
    };
    let relation = field(table, "table_name");
    let access = Some(field(table, "access_type")).filter(|access| !access.is_empty()).unwrap_or("table".into());
    let changes =
        ["insert", "replace", "update", "delete"].into_iter().find(|name| table.get(*name) == Some(&true.into()));
    let node_type = changes.map_or(access.clone(), |name| format!("{} ({access})", name.to_uppercase()));
    let cost = table.get("cost_info").and_then(Value::as_object);
    PlanNode {
        title: titled(&node_type, &relation),
        node_type,
        relation,
        index: field(table, "key"),
        cost: cost.map(|cost| first(cost, &["query_cost", "read_cost", "eval_cost"])).unwrap_or_default(),
        rows: first(table, &["rows_examined_per_scan", "rows_produced_per_join"]),
        details: [
            detail("Condition", field(table, "attached_condition")),
            detail("Columns", list(table, "used_columns")),
            (table.get("using_index") == Some(&true.into())).then(|| "Using index".into()),
        ]
        .into_iter()
        .flatten()
        .collect(),
        ..PlanNode::default()
    }
}

fn oceanbase_node(plan: &Fields) -> PlanNode {
    let child = |name: &str| name.strip_prefix("CHILD_").and_then(|number| number.parse::<u32>().ok());
    let mut nodes: Vec<_> =
        plan.iter().filter_map(|(name, value)| Some((child(name)?, oceanbase_node(value.as_object()?)))).collect();
    nodes.sort_by_key(|(number, _)| *number);
    let known = ["ID", "OPERATOR", "NAME", "EST.ROWS", "EST.TIME(us)", "COST"];
    let more = plan
        .iter()
        .filter(|(name, value)| !known.contains(&name.as_str()) && child(name).is_none() && !value.is_null());
    let node_type =
        Some(field(plan, "OPERATOR").trim().to_string()).filter(|name| !name.is_empty()).unwrap_or("Plan".into());
    let relation = field(plan, "NAME").trim().to_string();
    PlanNode {
        title: titled(&node_type, if relation == node_type { "" } else { &relation }),
        node_type,
        relation,
        cost: field(plan, "COST"),
        rows: field(plan, "EST.ROWS"),
        estimated_time: field(plan, "EST.TIME(us)"),
        details: more
            .map(|(name, value)| format!("{name}: {}", text(value).unwrap_or_else(|| value.to_string())))
            .collect(),
        children: nodes.into_iter().map(|(_, node)| node).collect(),
        ..PlanNode::default()
    }
}

fn line_node(line: &str) -> PlanNode {
    let line = line.trim().to_string();
    PlanNode { title: line.clone(), node_type: "Plan".into(), details: vec![line], ..PlanNode::default() }
}

/// The tree of a plan in which a line is under the line above that is indented less.
fn indented(lines: impl Iterator<Item = String>) -> Vec<PlanNode> {
    /// Ends the open branches that `depth` is not inside of.
    fn close(open: &mut Vec<(usize, PlanNode)>, roots: &mut Vec<PlanNode>, depth: usize) {
        while open.last().is_some_and(|(above, _)| *above >= depth) {
            let (_, node) = open.pop().unwrap();
            open.last_mut().map_or(&mut *roots, |(_, parent)| &mut parent.children).push(node);
        }
    }
    let (mut open, mut roots) = (Vec::new(), Vec::new());
    for line in lines.filter(|line| !line.trim().is_empty()) {
        let depth = (line.len() - line.trim_start().len()) / 2;
        close(&mut open, &mut roots, depth);
        open.push((depth, line_node(&line)));
    }
    close(&mut open, &mut roots, 0);
    roots
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read(database_type: DatabaseType, cells: &[Value]) -> Plan {
        let rows: Vec<_> = cells.iter().map(|cell| vec![cell.clone()]).collect();
        let result = json!({"columns": ["plan"], "rows": rows, "affected_rows": 0, "execution_time_ms": 0});
        parse(database_type, &serde_json::from_value(result).unwrap())
    }

    #[test]
    fn a_postgres_plan_is_read_with_what_was_measured() {
        let plan = read(
            DatabaseType::Postgres,
            &[json!(
                r#"[{"Plan": {"Node Type": "Sort", "Startup Cost": 0.00, "Total Cost": 62.90, "Plan Rows": 290,
            "Sort Key": ["a", "b"], "Actual Rows": 11, "Actual Loops": 2, "Actual Startup Time": 0.10, "Actual Total Time": 1,
            "Plans": [{"Node Type": "ModifyTable", "Operation": "Delete", "Relation Name": "t", "Index Name": "i", "Actual Loops": 1}]},
            "Planning Time": 1.5}]"#
            )],
        );
        assert!(plan.json && plan.raw.contains("\"Startup Cost\": 0,\n") && plan.raw.contains("62.9,"));
        let root = &plan.nodes[0];
        assert_eq!((root.cost.as_str(), root.rows.as_str()), ("0..62.9", "290"));
        assert_eq!(
            root.details,
            ["Sort: a, b", "Actual Rows: 11", "Actual Loops: 2", "Actual Time: 0.1..1 ms", "Planning Time: 1.5 ms"]
        );
        let child = &root.children[0];
        assert_eq!((child.title.as_str(), child.index.as_str()), ("Delete on t", "i"));
        assert!(child.details.is_empty());
    }

    #[test]
    fn a_mysql_plan_keeps_its_loops_and_operations() {
        let plan = read(
            DatabaseType::Mysql,
            &[json!({"query_block": {"cost_info": {"query_cost": "1.20"}, "ordering_operation": {"nested_loop": [
                {"table": {"table_name": "a", "access_type": "ALL", "rows_examined_per_scan": 3}},
                {"table": {"table_name": "b", "access_type": "ref", "key": "k", "using_index": true, "update": true}},
            ]}}})],
        );
        let sort = &plan.nodes[0].children[0];
        assert_eq!((plan.nodes[0].cost.as_str(), sort.node_type.as_str()), ("1.20", "ordering_operation"));
        let titles: Vec<_> = sort.children.iter().map(|node| node.title.as_str()).collect();
        assert_eq!(titles, ["ALL on a", "UPDATE (ref) on b"]);
        assert_eq!(sort.children[1].details, ["Using index"]);
    }

    #[test]
    fn an_indented_plan_becomes_a_tree() {
        let lines = ["Sort", "  ->  Join", "        Cond: x", "        ->  Scan", "  Note"].map(|line| json!(line));
        let plan = read(DatabaseType::OpenGauss, &lines);
        assert_eq!(plan.nodes.len(), 1);
        let join = &plan.nodes[0].children[0];
        assert_eq!((plan.nodes[0].children.len(), join.children.len()), (2, 2));
        assert_eq!(join.children[1].title, "->  Scan");
    }

    #[test]
    fn spark_tells_a_failure_in_the_plan() {
        let lines = |lines: &str| read(DatabaseType::Spark, &[json!(lines)]);
        assert_eq!(lines("== Physical Plan ==\n*(1) Scan t\n").nodes[1].title, "*(1) Scan t");
        assert_eq!(
            lines("Error occurred during query planning:\nno table t").error.unwrap(),
            "Error occurred during query planning:\nno table t"
        );
    }

    #[test]
    fn a_server_names_the_formats_it_has() {
        let error = "Invalid explain option: FORMAT. Valid options are: [TEXT, 'JSON']";
        assert_eq!(accepted_formats(error).unwrap(), ["TEXT", "JSON"]);
        assert_eq!(accepted_formats("syntax error"), None);
    }
}

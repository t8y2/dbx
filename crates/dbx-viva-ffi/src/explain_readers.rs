//! Plans that are neither JSON nor lines: the ShowPlan XML of SQL Server and the table
//! DBMS_XPLAN draws for Oracle, both read as `explainPlan.ts` of the web client does, and
//! the steps of SQLite, which it only shows as JSON.

use quick_xml::encoding::Decoder;
use quick_xml::events::{BytesStart, Event};

use serde_json::Value;

use crate::explain::{PlanNode, detail, titled};

/// An element of the XML, by its name without the namespace.
#[derive(Default)]
struct Element {
    name: String,
    attributes: Vec<(String, String)>,
    children: Vec<Element>,
}

impl Element {
    fn read(start: &BytesStart, decoder: Decoder) -> Result<Self, String> {
        let attributes = start.attributes().map(|attribute| {
            let attribute = attribute.map_err(|error| error.to_string())?;
            let value = attribute.decode_and_unescape_value(decoder).map_err(|error| error.to_string())?;
            Ok((String::from_utf8_lossy(attribute.key.as_ref()).into_owned(), value.into_owned()))
        });
        Ok(Self {
            name: String::from_utf8_lossy(start.local_name().as_ref()).into_owned(),
            attributes: attributes.collect::<Result<_, String>>()?,
            children: Vec::new(),
        })
    }

    /// An attribute, or an empty text.
    fn of(&self, name: &str) -> String {
        self.attributes.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone()).unwrap_or_default()
    }

    fn number(&self, name: &str) -> Option<f64> {
        self.of(name).trim().parse().ok().filter(|number: &f64| number.is_finite())
    }

    /// The elements of a name that belong to this operator and not to one below it. Those
    /// right below it are found by their own name.
    fn region<'a>(&'a self, name: &str, found: &mut Vec<&'a Element>) {
        for child in &self.children {
            if child.name == name {
                found.push(child);
            }
            if child.name != "RelOp" {
                child.region(name, found);
            }
        }
    }

    fn all(&self, name: &str) -> Vec<&Element> {
        let mut found = Vec::new();
        self.region(name, &mut found);
        found
    }
}

fn read_xml(text: &str) -> Result<Element, String> {
    let mut reader = quick_xml::Reader::from_str(text);
    let mut open = vec![Element::default()];
    loop {
        match reader.read_event().map_err(|error| error.to_string())? {
            Event::Start(start) => open.push(Element::read(&start, reader.decoder())?),
            Event::Empty(start) => {
                open.last_mut().expect("the root stays").children.push(Element::read(&start, reader.decoder())?)
            }
            Event::End(_) => {
                let element = open.pop().expect("the reader checks the names");
                open.last_mut().ok_or("an element ends that was not opened")?.children.push(element);
            }
            Event::Eof if open.len() == 1 => return Ok(open.remove(0)),
            Event::Eof => return Err("it is cut off".into()),
            _ => {}
        }
    }
}

pub(crate) const SHOWPLAN: &str = "<ShowPlanXML";

/// The operators in the plans of a batch, one tree for each statement.
pub(crate) fn sql_server(xml: &str) -> Result<Vec<PlanNode>, String> {
    let root = read_xml(xml).map_err(|error| format!("Invalid SQL Server ShowPlan XML: {error}"))?;
    let plan = root.children.first().filter(|plan| plan.name == "ShowPlanXML");
    let roots = plan.ok_or("Invalid SQL Server ShowPlan XML root element")?.all("RelOp");
    if roots.is_empty() {
        return Err("SQL Server ShowPlan XML contains no RelOp nodes".into());
    }
    Ok(roots.into_iter().map(operator).collect())
}

fn operator(element: &Element) -> PlanNode {
    let logical = element.of("LogicalOp");
    let node_type =
        [element.of("PhysicalOp"), logical.clone(), "Plan".into()].into_iter().find(|name| !name.is_empty());
    let node_type = node_type.unwrap_or_default();
    let objects = element.all("Object");
    let name = |attribute: &str| objects.first().map(|object| plain(&object.of(attribute))).unwrap_or_default();
    let (schema, table) = (name("Schema"), name("Table"));
    let relation = if schema.is_empty() || table.is_empty() { table } else { format!("{schema}.{table}") };
    let mut details: Vec<String> = [
        detail("Logical", logical).filter(|_| element.of("LogicalOp") != node_type),
        detail("Estimated Rows Read", element.of("EstimatedRowsRead")),
        detail("Estimated I/O", element.of("EstimateIO")),
        detail("Estimated CPU", element.of("EstimateCPU")),
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut expressions: Vec<String> = Vec::new();
    for scalar in element.all("ScalarOperator") {
        let expression = scalar.of("ScalarString").trim().to_string();
        if !expression.is_empty() && !expressions.contains(&expression) {
            expressions.push(expression);
        }
    }
    details.extend(expressions.into_iter().take(3).map(|expression| format!("Expression: {expression}")));
    details.extend(measured(element));
    PlanNode {
        title: titled(&node_type, &relation),
        node_type,
        relation,
        index: name("Index"),
        cost: element.of("EstimatedTotalSubtreeCost"),
        rows: element.of("EstimateRows"),
        details,
        children: element.all("RelOp").into_iter().map(operator).collect(),
        ..PlanNode::default()
    }
}

/// A name without its brackets.
fn plain(name: &str) -> String {
    let inner = name.strip_prefix('[').and_then(|name| name.strip_suffix(']'));
    inner.map_or(name.into(), |name| name.replace("]]", "]"))
}

/// What the operator did, when the statement ran for the plan.
fn measured(element: &Element) -> Vec<String> {
    let threads = element.all("RunTimeCountersPerThread");
    if threads.is_empty() {
        return Vec::new();
    }
    let sum = |name: &str| threads.iter().filter_map(|thread| thread.number(name)).sum::<f64>();
    let known = |name: &str| threads.iter().any(|thread| thread.number(name).is_some());
    let (rows, executions) = (sum("ActualRows"), sum("ActualExecutions"));
    let active = threads.iter().filter(|thread| thread.number("ActualExecutions").unwrap_or(0.0) > 0.0).count();
    let mut details = vec![format!("Actual Rows: {rows}")];
    if threads.len() > 1 {
        details.push(format!("Actual Threads: {}", threads.len()));
    }
    if executions > 1.0 {
        details.push(format!("Actual Executions: {executions}"));
    }
    // The estimated rows are those of one execution. A parallel operator has one execution
    // in each thread, which together are one.
    if executions / (if active == 0 { threads.len() } else { active }) as f64 > 1.0 {
        details.push(format!("Actual Rows Per Execution: {}", short(rows / executions)));
    }
    if known("ActualElapsedms") {
        let longest = threads.iter().filter_map(|thread| thread.number("ActualElapsedms")).fold(0.0, f64::max);
        details.push(format!("Actual Time: {} ms", short(longest)));
    }
    if known("ActualCPUms") {
        details.push(format!("Actual CPU: {} ms", short(sum("ActualCPUms"))));
    }
    details
}

fn short(number: f64) -> f64 {
    (number * 100.0).round() / 100.0
}

/// The operations in the table of DBMS_XPLAN, in which one is indented below another.
pub(crate) fn oracle(text: &str) -> Vec<PlanNode> {
    let lines: Vec<_> = text.lines().collect();
    let is_header = |line: &&str| {
        line.strip_prefix('|').is_some_and(|rest| rest.trim_start().to_lowercase().starts_with("id"))
            && line.contains("Operation")
    };
    let Some(at) = lines.iter().position(|line| is_header(line)) else { return Vec::new() };
    let headers: Vec<_> = cells(lines[at]).iter().map(|cell| cell.trim().to_lowercase()).collect();
    let column = |name: &str| headers.iter().position(|header| header.split_whitespace().next() == Some(name));
    let places = ["id", "operation", "name", "rows", "bytes", "cost", "time"].map(column);
    let predicates = oracle_predicates(&lines);

    let (mut open, mut roots): (Vec<(usize, PlanNode)>, Vec<PlanNode>) = (Vec::new(), Vec::new());
    for line in &lines[at + 1..] {
        let cells = cells(line);
        let raw = |place: usize| places[place].and_then(|place| cells.get(place)).copied().unwrap_or_default();
        let cell = |place: usize| raw(place).trim().to_string();
        let id: String = raw(0).chars().filter(char::is_ascii_digit).collect();
        let operation = cell(1);
        if id.is_empty() || operation.is_empty() {
            continue;
        }
        let depth = raw(1).len() - raw(1).trim_start().len();
        close(&mut open, &mut roots, depth);
        let words: Vec<_> = operation.split_whitespace().collect();
        let index = words.contains(&"INDEX") && !operation.contains("TABLE ACCESS");
        let name = cell(2);
        let mut details: Vec<_> = [detail("Bytes", cell(4)), detail("Time", cell(6))].into_iter().flatten().collect();
        let own = predicates.iter().filter(|(of, _)| *of == id);
        details.extend(own.map(|(_, predicate)| format!("Predicate: {predicate}")));
        open.push((
            depth,
            PlanNode {
                title: titled(&operation, &name),
                node_type: operation,
                relation: if index { String::new() } else { name.clone() },
                index: if index { name } else { String::new() },
                cost: cell(5),
                rows: cell(3),
                details,
                ..PlanNode::default()
            },
        ));
    }
    close(&mut open, &mut roots, 0);
    roots
}

/// End the operations that one at `depth` is not below.
fn close(open: &mut Vec<(usize, PlanNode)>, roots: &mut Vec<PlanNode>, depth: usize) {
    while open.last().is_some_and(|(above, _)| *above >= depth) {
        let (_, node) = open.pop().expect("there is a last one");
        open.last_mut().map_or(&mut *roots, |(_, parent)| &mut parent.children).push(node);
    }
}

fn cells(line: &str) -> Vec<&str> {
    let parts: Vec<_> = line.split('|').collect();
    if line.starts_with('|') && parts.len() >= 3 { parts[1..parts.len() - 1].to_vec() } else { Vec::new() }
}

/// The conditions below the table, with the number of the operation that checks each.
fn oracle_predicates(lines: &[&str]) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = Vec::new();
    let heading = |line: &&str| line.trim().to_lowercase().starts_with("predicate information");
    for line in lines.iter().skip_while(|line| !heading(line)).skip(1).map(|line| line.trim()) {
        if line.is_empty() || line.chars().all(|sign| sign == '-') {
            continue;
        }
        if line.to_lowercase().split(|sign: char| !sign.is_alphanumeric()).next() == Some("note") {
            break;
        }
        let entry = line.split_once('-').filter(|(id, _)| {
            let id = id.trim();
            !id.is_empty() && id.chars().all(|sign| sign.is_ascii_digit())
        });
        let starts = ["access", "filter", "storage"]
            .iter()
            .any(|word| line.to_lowercase().strip_prefix(word).is_some_and(|rest| rest.trim_start().starts_with('(')));
        match (entry, found.last_mut()) {
            (Some((id, condition)), _) => found.push((id.trim().into(), condition.trim().into())),
            (None, Some((id, _))) if starts => {
                let id = id.clone();
                found.push((id, line.into()));
            }
            (None, Some((_, condition))) => *condition += &format!(" {line}"),
            (None, None) => {}
        }
    }
    found
}

/// The steps of a SQLite plan, each of which names the one it is part of.
pub(crate) fn sqlite(rows: &[Vec<Value>]) -> Vec<PlanNode> {
    steps_below(rows, 0)
}

fn steps_below(rows: &[Vec<Value>], parent: i64) -> Vec<PlanNode> {
    let number = |row: &[Value], i: usize| row.get(i).and_then(Value::as_i64);
    let mut nodes = Vec::new();
    for (at, row) in rows.iter().enumerate() {
        if number(row, 1) != Some(parent) {
            continue;
        }
        let mut node = sqlite_node(row.get(3).and_then(Value::as_str).unwrap_or_default());
        // A step comes after the one it is part of.
        node.children = number(row, 0).map(|id| steps_below(&rows[at + 1..], id)).unwrap_or_default();
        nodes.push(node);
    }
    nodes
}

/// SQLite says what a step does in words: "SEARCH orders USING INDEX i (customer_id=?)".
fn sqlite_node(step: &str) -> PlanNode {
    let mut node = PlanNode { title: step.into(), node_type: step.into(), ..PlanNode::default() };
    for kind in ["SCAN", "SEARCH"] {
        let Some(table) = step.strip_prefix(kind).and_then(|rest| rest.strip_prefix(' ')) else { continue };
        let (table, way) = table.split_once(" USING ").unwrap_or((table, ""));
        node.node_type = kind.into();
        node.relation = table.into();
        if let Some((_, index)) = way.split_once("INDEX ") {
            node.index = index.split_once(" (").map_or(index, |(name, _)| name).into();
        }
        node.title = titled(kind, table);
        if !way.is_empty() {
            node.details.push(format!("USING {way}"));
        }
    }
    node
}

/// The steps as text, each indented below the one it is part of.
pub(crate) fn outline(nodes: &[PlanNode], depth: usize) -> String {
    let line = |node: &PlanNode| {
        let way = node.details.iter().map(|detail| format!(" {detail}")).collect::<String>();
        format!("{}{}{way}\n{}", "  ".repeat(depth), node.title, outline(&node.children, depth + 1))
    };
    nodes.iter().map(line).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_showplan_has_the_operators_of_each_statement() {
        let counters = |thread: u8, rows: u8| {
            format!(
                r#"<RunTimeCountersPerThread Thread="{thread}" ActualRows="{rows}" ActualExecutions="1" ActualElapsedms="{rows}" ActualCPUms="1"/>"#
            )
        };
        let xml = format!(
            r#"<?xml version="1.0"?><p:ShowPlanXML xmlns:p="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><p:BatchSequence><p:Batch><p:Statements><p:StmtSimple StatementText="a &lt; b"><p:QueryPlan>
            <p:RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="2.5" EstimatedTotalSubtreeCost="0.01" EstimateIO="0"><p:NestedLoops>
            <p:RelOp NodeId="1" PhysicalOp="Clustered Index Seek" LogicalOp="Clustered Index Seek" EstimateRows="1"><p:RunTimeInformation>{}{}</p:RunTimeInformation><p:IndexScan><p:Object Database="[shop]" Schema="[sales]" Table="[order]]s]" Index="[pk]"/><p:Predicate><p:ScalarOperator ScalarString="[a]=(1)"/><p:ScalarOperator ScalarString="[a]=(1)"/></p:Predicate></p:IndexScan></p:RelOp>
            </p:NestedLoops></p:RelOp></p:QueryPlan></p:StmtSimple><p:StmtSimple><p:RelOp PhysicalOp="Constant Scan"/></p:StmtSimple></p:Statements></p:Batch></p:BatchSequence></p:ShowPlanXML>"#,
            counters(1, 4),
            counters(2, 3),
        );
        let nodes = sql_server(&xml).unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(
            (nodes[0].title.as_str(), nodes[0].cost.as_str(), nodes[0].rows.as_str()),
            ("Nested Loops", "0.01", "2.5")
        );
        assert_eq!(nodes[0].details, ["Logical: Inner Join", "Estimated I/O: 0"]);
        let seek = &nodes[0].children[0];
        assert_eq!((seek.title.as_str(), seek.index.as_str()), ("Clustered Index Seek on sales.order]s", "pk"));
        assert_eq!(
            seek.details,
            [
                "Expression: [a]=(1)",
                "Actual Rows: 7",
                "Actual Threads: 2",
                "Actual Executions: 2",
                "Actual Time: 4 ms",
                "Actual CPU: 2 ms"
            ]
        );
        for wrong in ["<a/>", "<ShowPlanXML/>", "<ShowPlanXML><RelOp>", "no"] {
            assert!(sql_server(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn a_table_of_oracle_is_a_tree_with_its_predicates() {
        let text = "Plan hash value: 1\n\n\
            ---\n\
            | Id  | Operation                    | Name | Rows  | Bytes | Cost (%CPU)| Time     |\n\
            ---\n\
            |   0 | SELECT STATEMENT             |      |     1 |    87 |     2   (0)| 00:00:01 |\n\
            |*  1 |  TABLE ACCESS BY INDEX ROWID | EMP  |     1 |    87 |     2   (0)| 00:00:01 |\n\
            |*  2 |   INDEX UNIQUE SCAN          | PK   |     1 |       |     1   (0)| 00:00:01 |\n\
            ---\n\n\
            Predicate Information (identified by operation id):\n---\n\n   \
            1 - filter(\"SAL\">100 AND\n              \"A\"=1)\n   2 - access(\"ID\"=1)\n       filter(\"B\"=2)\n\nNote\n-----\n   - dynamic statistics used\n";
        let nodes = oracle(text);
        assert_eq!(nodes.len(), 1);
        let table = &nodes[0].children[0];
        assert_eq!((table.title.as_str(), table.cost.as_str()), ("TABLE ACCESS BY INDEX ROWID on EMP", "2   (0)"));
        assert_eq!(table.details, ["Bytes: 87", "Time: 00:00:01", "Predicate: filter(\"SAL\">100 AND \"A\"=1)"]);
        let index = &table.children[0];
        assert_eq!((index.relation.as_str(), index.index.as_str()), ("", "PK"));
        assert_eq!(index.details[1..], ["Predicate: access(\"ID\"=1)", "Predicate: filter(\"B\"=2)"]);
        assert!(oracle("ORA-00942").is_empty());
    }

    #[test]
    fn the_steps_of_sqlite_become_a_tree() {
        let step = |id: i64, parent: i64, words: &str| vec![json!(id), json!(parent), json!(0), json!(words)];
        let nodes = sqlite(&[
            step(3, 0, "CO-ROUTINE new ones"),
            step(5, 3, "SEARCH o USING COVERING INDEX ix a (customer_id=?)"),
            step(20, 0, "SCAN new ones"),
            step(31, 0, "USE TEMP B-TREE FOR ORDER BY"),
        ]);
        assert_eq!(nodes.len(), 3);
        let search = &nodes[0].children[0];
        assert_eq!((&*search.title, &*search.relation, &*search.index), ("SEARCH on o", "o", "ix a"));
        assert_eq!((&*nodes[1].relation, &*nodes[2].title), ("new ones", "USE TEMP B-TREE FOR ORDER BY"));
        assert!(outline(&nodes, 0).contains("\n  SEARCH on o USING COVERING INDEX ix a (customer_id=?)\n"));
    }
}

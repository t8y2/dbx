//! The parameters of a procedure and the statement that calls it.
//!
//! It follows `routineParameters.ts` and `routineExecutionSql.ts` for PostgreSQL and the
//! databases that call procedures as it does, MySQL, SQL Server, Oracle and Dameng. Change
//! both sides together.

use dbx_core::models::connection::DatabaseType;
use dbx_core::sql_dialect::quote_table_identifier;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::Session;
use crate::tree::ObjectRequest;

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Parameter {
    name: String,
    data_type: String,
    /// IN, OUT or INOUT.
    mode: String,
    has_default: bool,
    value: String,
    use_null: bool,
    use_default: bool,
}

#[derive(Deserialize)]
pub(crate) struct Call {
    #[serde(flatten)]
    object: ObjectRequest,
    parameters: Vec<Parameter>,
}

impl Parameter {
    fn accepts_input(&self) -> bool {
        self.mode != "OUT"
    }

    fn is_omitted(&self) -> bool {
        self.use_default && self.has_default
    }

    fn gives_output(&self) -> bool {
        matches!(self.mode.as_str(), "OUT" | "INOUT")
    }

    fn sql(&self, database_type: DatabaseType) -> String {
        let text = self.value.trim();
        if self.use_null || text.is_empty() {
            return "NULL".into();
        }
        if has_word(
            &self.data_type,
            &[
                "bigint", "int", "integer", "smallint", "tinyint", "serial", "number", "numeric", "decimal", "dec",
                "float", "double", "real", "money",
            ],
        ) {
            return text.into();
        }
        if has_word(&self.data_type, &["bool", "boolean", "bit"]) {
            let (yes, no) = if database_type == DatabaseType::SqlServer { ("1", "0") } else { ("TRUE", "FALSE") };
            match text.to_lowercase().as_str() {
                "true" | "t" | "yes" | "y" | "1" => return yes.into(),
                "false" | "f" | "no" | "n" | "0" => return no.into(),
                _ => {}
            }
        }
        literal(&self.value)
    }
}

fn has_word(text: &str, words: &[&str]) -> bool {
    text.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|word| words.contains(&word))
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn call_statement(database_type: DatabaseType, schema: Option<&str>, name: &str, parameters: &[Parameter]) -> String {
    let quote = |name: &str| quote_table_identifier(Some(database_type), name);
    if matches!(database_type, DatabaseType::Mysql | DatabaseType::SqlServer) {
        // A schema of MySQL is its database, which the connection is in.
        let schema = schema.filter(|schema| !schema.is_empty() && database_type == DatabaseType::SqlServer);
        let routine = schema.map(|schema| quote(schema) + ".").unwrap_or_default() + &quote(name);
        return call_with_output(database_type, &routine, parameters);
    }
    if matches!(database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle) {
        let schema = schema.filter(|schema| !schema.is_empty()).map(|schema| quote(schema) + ".").unwrap_or_default();
        return oracle_block(database_type, &(schema + &quote(name)), parameters);
    }
    let given: Vec<_> =
        parameters.iter().filter(|parameter| parameter.accepts_input() && !parameter.is_omitted()).collect();
    // What comes after an argument that is left out has to be named.
    let after_omitted = parameters
        .iter()
        .skip_while(|parameter| !(parameter.is_omitted() && parameter.accepts_input()))
        .any(|parameter| parameter.accepts_input() && !parameter.is_omitted());
    let named = after_omitted && parameters.iter().all(|parameter| !parameter.name.is_empty());
    let arguments: Vec<_> = given
        .into_iter()
        .map(|parameter| match named {
            true => format!("{} => {}", quote(&parameter.name), parameter.sql(database_type)),
            false => parameter.sql(database_type),
        })
        .collect();
    let schema = schema.filter(|schema| !schema.is_empty()).map(|schema| quote(schema) + ".").unwrap_or_default();
    let call = format!("{schema}{}({});", quote(name), arguments.join(", "));
    if database_type == DatabaseType::Dameng { format!("BEGIN\n  {call}\nEND;") } else { format!("CALL {call}") }
}

/// The PL/SQL block that calls a procedure of Oracle. What comes out goes to variables and is
/// printed, as far as PL/SQL can print it.
fn oracle_block(database_type: DatabaseType, routine: &str, parameters: &[Parameter]) -> String {
    let quote = |name: &str| quote_table_identifier(Some(database_type), name);
    // What comes after an argument that is left out has to be named. An argument that gives
    // something out is never left out.
    let left_out = |parameter: &Parameter| !parameter.gives_output() && parameter.is_omitted();
    let named = parameters
        .iter()
        .skip_while(|parameter| !(left_out(parameter) && parameter.accepts_input()))
        .any(|parameter| parameter.gives_output() || parameter.accepts_input() && !parameter.is_omitted())
        && parameters.iter().all(|parameter| !parameter.name.is_empty());
    let (mut declarations, mut arguments, mut prints) = (Vec::new(), Vec::new(), Vec::new());
    for (index, parameter) in parameters.iter().enumerate() {
        let value = if parameter.gives_output() {
            let variable = format!("dbx_output_{}", index + 1);
            let initial = match parameter.mode.as_str() {
                "INOUT" => format!(" := {}", parameter.sql(database_type)),
                _ => String::new(),
            };
            declarations.push(format!("  {variable} {}{initial};", oracle_variable_type(&parameter.data_type)));
            if let Some(printable) = oracle_printable(&parameter.data_type, &variable) {
                let label = literal(&format!("{} = ", parameter.name));
                prints.push(format!("  DBMS_OUTPUT.PUT_LINE({label} || {printable});"));
            }
            variable
        } else if parameter.accepts_input() && !parameter.is_omitted() {
            parameter.sql(database_type)
        } else {
            continue;
        };
        arguments.push(if named { format!("{} => {value}", quote(&parameter.name)) } else { value });
    }
    let call = format!("  {routine}({});", arguments.join(", "));
    if declarations.is_empty() {
        return format!("BEGIN\n{call}\nEND;");
    }
    let mut lines = vec!["DECLARE".to_string()];
    lines.append(&mut declarations);
    lines.extend(["BEGIN".into(), call]);
    lines.append(&mut prints);
    lines.push("END;".into());
    lines.join("\n")
}

/// `ALL_ARGUMENTS` tells no length, and PL/SQL wants one for a variable of text. CHAR is
/// padded to the length of the variable, so it gets that of a column.
fn oracle_variable_type(data_type: &str) -> String {
    let declared = data_type.trim();
    if declared.contains('(') {
        return declared.into();
    }
    match declared.to_uppercase().as_str() {
        name @ ("VARCHAR2" | "VARCHAR" | "RAW") => format!("{name}(32767)"),
        "NVARCHAR2" => "NVARCHAR2(10922)".into(),
        "CHAR" => "CHAR(2000)".into(),
        "NCHAR" => "NCHAR(1000)".into(),
        "REF CURSOR" => "SYS_REFCURSOR".into(),
        "PL/SQL BOOLEAN" => "BOOLEAN".into(),
        _ => declared.into(),
    }
}

/// What `DBMS_OUTPUT.PUT_LINE` can be given for a variable. It fails above 32767 bytes, and
/// would then fail the block after the procedure has run.
fn oracle_printable(data_type: &str, variable: &str) -> Option<String> {
    let name = data_type.split('(').next().unwrap_or_default().trim().to_uppercase();
    match name.split_whitespace().next().unwrap_or_default() {
        "VARCHAR2" | "VARCHAR" | "NVARCHAR2" | "CHAR" | "NCHAR" => Some(format!("SUBSTR({variable}, 1, 4000)")),
        "NUMBER" | "FLOAT" | "INTEGER" | "BINARY_INTEGER" | "PLS_INTEGER" | "BINARY_FLOAT" | "BINARY_DOUBLE"
        | "DATE" | "ROWID" | "UROWID" | "TIMESTAMP" | "INTERVAL" => Some(variable.into()),
        _ => None,
    }
}

/// A call of MySQL or SQL Server, which give what comes out to variables. They are selected
/// after it, so that the user sees them.
fn call_with_output(database_type: DatabaseType, routine: &str, parameters: &[Parameter]) -> String {
    let server = database_type == DatabaseType::SqlServer;
    let (mut before, mut arguments, mut after) = (Vec::new(), Vec::new(), Vec::new());
    for (index, parameter) in parameters.iter().enumerate() {
        let name = parameter.name.trim_start_matches('@');
        if parameter.is_omitted() && (server || !parameter.gives_output()) {
            continue;
        }
        let mut value = parameter.sql(database_type);
        if parameter.gives_output() {
            let variable = format!("@dbx_output_{}", index + 1);
            let given = parameter.accepts_input();
            before.push(match (server, given) {
                (true, true) => format!("DECLARE {variable} {} = {value};", parameter.data_type.trim()),
                (true, false) => format!("DECLARE {variable} {};", parameter.data_type.trim()),
                (false, true) => format!("SET {variable} = {value};"),
                (false, false) => format!("SET {variable} = NULL;"),
            });
            after.push(format!("{variable} AS {}", quote_table_identifier(Some(database_type), name)));
            value = if server { format!("{variable} OUTPUT") } else { variable };
        }
        arguments.push(if server { format!("@{name} = {value}") } else { value });
    }
    let arguments = arguments.join(", ");
    before.push(match (server, arguments.is_empty()) {
        (true, true) => format!("EXEC {routine};"),
        (true, false) => format!("EXEC {routine} {arguments};"),
        _ => format!("CALL {routine}({arguments});"),
    });
    if !after.is_empty() {
        before.push(format!("SELECT {};", after.join(", ")));
    }
    before.join("\n")
}

/// A type of SQL Server as a variable is declared with it. The server tells the length in
/// bytes.
fn declared_type(name: &str, schema: &str, own: bool, [length, precision, scale]: [i64; 3]) -> String {
    let quote = |name: &str| quote_table_identifier(Some(DatabaseType::SqlServer), name);
    let sized = |length: i64| if length < 0 { "max".to_string() } else { length.max(1).to_string() };
    match name.to_lowercase().as_str() {
        _ if own => format!("{}.{}", quote(schema), quote(name)),
        "varchar" | "char" | "varbinary" | "binary" => format!("{name}({})", sized(length)),
        "nvarchar" | "nchar" => format!("{name}({})", sized(if length < 0 { length } else { length / 2 })),
        "decimal" | "numeric" => format!("{name}({precision},{scale})"),
        "datetime2" | "datetimeoffset" | "time" => format!("{name}({scale})"),
        "float" => format!("{name}({precision})"),
        _ => name.into(),
    }
}

const MYSQL_PARAMETERS: &str = "\
SELECT PARAMETER_NAME, DTD_IDENTIFIER, COALESCE(PARAMETER_MODE, 'IN'), ORDINAL_POSITION, 0
FROM information_schema.PARAMETERS
WHERE SPECIFIC_SCHEMA = $schema AND SPECIFIC_NAME = $name AND ORDINAL_POSITION > 0
ORDER BY ORDINAL_POSITION";

/// `has_default_value` is only ever set for procedures in CLR, so a parameter that is left
/// out cannot be offered for others.
const SQLSERVER_PARAMETERS: &str = "\
SELECT p.name, t.name, CASE WHEN p.is_output = 1 THEN 'OUT' ELSE 'IN' END, p.parameter_id,
  CONVERT(int, p.has_default_value), CONVERT(int, p.max_length), CONVERT(int, p.precision), CONVERT(int, p.scale),
  SCHEMA_NAME(t.schema_id), CONVERT(int, t.is_user_defined)
FROM sys.parameters p
JOIN sys.objects o ON o.object_id = p.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.types t ON t.user_type_id = p.user_type_id
WHERE o.type IN ('P', 'PC') AND s.name = $schema AND o.name = $name
ORDER BY p.parameter_id";

const ORACLE_PARAMETERS: &str = "\
SELECT ARGUMENT_NAME, DATA_TYPE, IN_OUT, POSITION, DEFAULTED
FROM ALL_ARGUMENTS
WHERE OWNER = UPPER($schema) AND OBJECT_NAME = UPPER($name) AND POSITION > 0
ORDER BY SEQUENCE";

const PARAMETERS: &str = "\
SELECT
  NULLIF(arg.name, '') AS name,
  arg.data_type,
  CASE arg.mode WHEN 'o' THEN 'OUT' WHEN 'b' THEN 'INOUT' WHEN 't' THEN 'OUT' ELSE 'IN' END AS mode,
  arg.ordinal,
  COALESCE(arg.mode, 'i') IN ('i', 'b', 'v') AND p.pronargdefaults > 0
    AND arg.input_ordinal > p.pronargs - p.pronargdefaults AS has_default
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN LATERAL (
  SELECT
    gs.ordinal AS ordinal,
    p.proargnames[gs.ordinal] AS name,
    CASE
      WHEN p.proallargtypes IS NULL THEN p.proargtypes[gs.ordinal - 1]
      ELSE p.proallargtypes[gs.ordinal]
    END::regtype::text AS data_type,
    COALESCE(p.proargmodes[gs.ordinal], 'i') AS mode,
    COUNT(*) FILTER (WHERE COALESCE(p.proargmodes[gs.ordinal], 'i') IN ('i', 'b', 'v')) OVER (ORDER BY gs.ordinal) AS input_ordinal
  FROM generate_series(1, COALESCE(array_length(p.proallargtypes, 1), p.pronargs)) AS gs(ordinal)
) arg
WHERE p.prokind = 'p' AND n.nspname = $schema AND p.proname = $name
ORDER BY p.oid, arg.ordinal;";

impl Session {
    pub(crate) fn routine_parameters(&self, object: ObjectRequest) -> Result<Vec<Parameter>, String> {
        let database_type = self.database_type(&object.target.connection_id)?;
        let (sql, usual) = match database_type {
            DatabaseType::Postgres => (PARAMETERS, "public"),
            DatabaseType::Mysql => (MYSQL_PARAMETERS, object.target.database.as_str()),
            DatabaseType::SqlServer => (SQLSERVER_PARAMETERS, "dbo"),
            DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng => {
                (ORACLE_PARAMETERS, object.target.database.as_str())
            }
            _ => return Ok(Vec::new()), // as the web client, which then calls it as it is
        };
        let schema = object.target.schema.clone().filter(|schema| !schema.is_empty()).unwrap_or_else(|| usual.into());
        let literal = |text: &str| match database_type {
            DatabaseType::Mysql => crate::accounts::literal(text),
            _ => literal(text),
        };
        let sql = sql.replace("$schema", &literal(&schema)).replace("$name", &literal(&object.name));
        let result = match self.rows(object.target.clone(), sql.clone()) {
            // Older versions of Oracle do not tell which parameters have a default.
            Err(error) if database_type == DatabaseType::Oracle && error.contains("ORA-00904") => {
                self.rows(object.target, sql.replace("DEFAULTED", "NULL"))?
            }
            result => result?,
        };
        let text = |value: Option<&Value>| match value {
            Some(Value::String(text)) => text.clone(),
            None | Some(Value::Null) => String::new(),
            Some(other) => other.to_string(),
        };
        let number = |value: Option<&Value>| text(value).parse::<i64>().unwrap_or_default();
        Ok(result
            .rows
            .iter()
            .enumerate()
            .map(|(index, row)| Parameter {
                name: Some(text(row.first())).filter(|name| !name.is_empty()).unwrap_or(format!("arg{}", index + 1)),
                data_type: match database_type {
                    DatabaseType::SqlServer => declared_type(
                        &text(row.get(1)),
                        &text(row.get(8)),
                        number(row.get(9)) == 1,
                        [5, 6, 7].map(|at| number(row.get(at))),
                    ),
                    _ => text(row.get(1)),
                },
                mode: text(row.get(2)).replace('/', "").to_uppercase(),
                has_default: matches!(text(row.get(4)).as_str(), "true" | "1" | "Y" | "YES"),
                ..Default::default()
            })
            .collect())
    }

    pub(crate) fn routine_call(&self, call: Call) -> Result<String, String> {
        let database_type = self.database_type(&call.object.target.connection_id)?;
        Ok(call_statement(database_type, call.object.target.schema.as_deref(), &call.object.name, &call.parameters))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parameter(name: &str, data_type: &str, value: &str) -> Parameter {
        Parameter {
            name: name.into(),
            data_type: data_type.into(),
            mode: "IN".into(),
            value: value.into(),
            ..Default::default()
        }
    }

    fn call(parameters: &[Parameter]) -> String {
        call_statement(DatabaseType::Postgres, Some("s"), "p", parameters)
    }

    #[test]
    fn values_are_written_by_their_type() {
        let parameters = [
            parameter("a", "integer", " 7 "),
            parameter("b", "text", "it's"),
            parameter("c", "boolean", "Yes"),
            parameter("d", "numeric(10,2)", ""),
            parameter("e", "point", "1"),
            Parameter { use_null: true, ..parameter("f", "text", "x") },
            Parameter { mode: "OUT".into(), ..parameter("g", "integer", "") },
        ];
        assert_eq!(call(&parameters), r#"CALL "s"."p"(7, 'it''s', TRUE, NULL, '1', NULL);"#);
    }

    #[test]
    fn arguments_after_one_left_out_are_named() {
        let omitted = || Parameter { has_default: true, use_default: true, ..parameter("a", "integer", "1") };
        assert_eq!(call(&[omitted(), parameter("b", "integer", "2")]), r#"CALL "s"."p"("b" => 2);"#);
        assert_eq!(call(&[parameter("b", "integer", "2"), omitted()]), r#"CALL "s"."p"(2);"#);
    }

    #[test]
    fn what_comes_out_is_selected_after_the_call() {
        let mut total = parameter("total", "decimal(10,2)", "");
        total.mode = "OUT".into();
        let mut count = parameter("count", "int", "2");
        count.mode = "INOUT".into();
        let given = [parameter("note", "varchar(20)", "it's"), total, count];
        assert_eq!(
            call_statement(DatabaseType::Mysql, None, "p", &given),
            "SET @dbx_output_2 = NULL;\nSET @dbx_output_3 = 2;\nCALL `p`('it''s', @dbx_output_2, @dbx_output_3);\n\
             SELECT @dbx_output_2 AS `total`, @dbx_output_3 AS `count`;"
        );
        let [note, mut total, _] = given;
        total.name = "@total".into();
        assert_eq!(
            call_statement(DatabaseType::SqlServer, Some("dbo"), "p", &[note, total, parameter("@on", "bit", "yes")]),
            "DECLARE @dbx_output_2 decimal(10,2);\nEXEC [dbo].[p] @note = 'it''s', @total = @dbx_output_2 OUTPUT, \
             @on = 1;\nSELECT @dbx_output_2 AS [total];"
        );
        assert_eq!(call_statement(DatabaseType::SqlServer, Some("dbo"), "p", &[]), "EXEC [dbo].[p];");
        assert_eq!(call_statement(DatabaseType::Dameng, Some("S"), "P", &[]), "BEGIN\n  \"S\".\"P\"();\nEND;");
    }

    #[test]
    fn oracle_calls_in_a_block_and_prints_what_comes_out() {
        let block = |parameters: &[Parameter]| call_statement(DatabaseType::Oracle, Some("S"), "P", parameters);
        assert_eq!(block(&[]), "BEGIN\n  \"S\".\"P\"();\nEND;");
        let total = Parameter { mode: "OUT".into(), ..parameter("TOTAL", "NUMBER", "") };
        let note = Parameter { mode: "INOUT".into(), ..parameter("NOTE", "VARCHAR2", "a'b") };
        let cursor = Parameter { mode: "OUT".into(), ..parameter("ROWS", "REF CURSOR", "") };
        assert_eq!(
            block(&[parameter("ID", "NUMBER", "7"), total, note, cursor]),
            "DECLARE\n  dbx_output_2 NUMBER;\n  dbx_output_3 VARCHAR2(32767) := 'a''b';\n  dbx_output_4 SYS_REFCURSOR;\n\
             BEGIN\n  \"S\".\"P\"(7, dbx_output_2, dbx_output_3, dbx_output_4);\n  \
             DBMS_OUTPUT.PUT_LINE('TOTAL = ' || dbx_output_2);\n  \
             DBMS_OUTPUT.PUT_LINE('NOTE = ' || SUBSTR(dbx_output_3, 1, 4000));\nEND;"
        );
        let omitted = Parameter { has_default: true, use_default: true, ..parameter("A", "NUMBER", "1") };
        assert_eq!(block(&[omitted, parameter("B", "DATE", "x")]), "BEGIN\n  \"S\".\"P\"(\"B\" => 'x');\nEND;");
    }

    #[test]
    fn a_type_of_sql_server_is_declared_with_its_size() {
        let declared = |name, numbers| declared_type(name, "dbo", false, numbers);
        assert_eq!(declared("nvarchar", [40, 0, 0]), "nvarchar(20)");
        assert_eq!(declared("nvarchar", [-1, 0, 0]), "nvarchar(max)");
        assert_eq!(declared("varchar", [40, 0, 0]), "varchar(40)");
        assert_eq!(declared("decimal", [9, 10, 2]), "decimal(10,2)");
        assert_eq!(declared("int", [4, 10, 0]), "int");
        assert_eq!(declared_type("money type", "app", true, [0; 3]), "[app].[money type]");
    }
}

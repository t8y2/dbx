//! The parameters of a procedure and the statement that calls it.
//!
//! It follows `routineParameters.ts` and `routineExecutionSql.ts` for PostgreSQL and the
//! databases that call procedures as it does. Change both sides together.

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

    fn sql(&self) -> String {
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
            match text.to_lowercase().as_str() {
                "true" | "t" | "yes" | "y" | "1" => return "TRUE".into(),
                "false" | "f" | "no" | "n" | "0" => return "FALSE".into(),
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
            true => format!("{} => {}", quote(&parameter.name), parameter.sql()),
            false => parameter.sql(),
        })
        .collect();
    let schema = schema.filter(|schema| !schema.is_empty()).map(|schema| quote(schema) + ".").unwrap_or_default();
    format!("CALL {schema}{}({});", quote(name), arguments.join(", "))
}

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
        if self.database_type(&object.target.connection_id)? != DatabaseType::Postgres {
            return Ok(Vec::new()); // as the web client, which then calls it as it is
        }
        let schema = object.target.schema.clone().unwrap_or_else(|| "public".into());
        let sql = PARAMETERS.replace("$schema", &literal(&schema)).replace("$name", &literal(&object.name));
        let result = self.rows(object.target, sql)?;
        let text = |value: Option<&Value>| value.and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(result
            .rows
            .iter()
            .enumerate()
            .map(|(index, row)| Parameter {
                name: Some(text(row.first())).filter(|name| !name.is_empty()).unwrap_or(format!("arg{}", index + 1)),
                data_type: text(row.get(1)),
                mode: text(row.get(2)),
                has_default: row.get(4) == Some(&Value::Bool(true)),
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
}

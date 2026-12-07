use dbx_sql::parameter_defaults::{builtin_type_matches, declarations, Parameter};
use serde_json::Value;
use std::collections::HashMap;

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn type_matches(parameter: &Parameter, argument: &Value, signature: &Value) -> Option<bool> {
    let declared = parameter.data_type.as_str();
    // %TYPE and aliases need database resolution; never borrow another overload's default.
    if declared.contains('%') {
        return None;
    }
    let owner = text(argument, "typeOwner");
    let name = text(argument, "typeName");
    let subname = text(argument, "typeSubname");
    let actual = text(argument, "type");
    if actual == "REF CURSOR" {
        // Oracle can describe its built-in weak cursor with or without the SYS.STANDARD identity.
        let unqualified = ["typeOwner", "typeName", "typeSubname"].into_iter().all(|field| argument[field].is_null());
        let sys_standard = (owner, name, subname) == ("SYS", "STANDARD", "SYS_REFCURSOR");
        if parameter.quoted_type || (!unqualified && !sys_standard) {
            return None;
        }
        return builtin_type_matches(declared, actual);
    }
    if !owner.is_empty() || !name.is_empty() {
        let identity =
            [owner, name, subname].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" . ");
        if declared == identity {
            return Some(true);
        }
        if owner == text(signature, "schema") {
            if declared == [name, subname].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" . ") {
                return Some(true);
            }
            if name == text(signature, "packageName") && !subname.is_empty() && declared == subname {
                return Some(true);
            }
        }
        return None;
    }
    if parameter.quoted_type {
        return None;
    }
    builtin_type_matches(declared, actual)
}

fn source_identity(signature: &Value) -> (&str, &str, &str) {
    let owner = text(signature, "schema");
    let package = text(signature, "packageName");
    if package.is_empty() {
        (owner, text(signature, "objectName"), text(signature, "objectType"))
    } else {
        (owner, package, "PACKAGE")
    }
}

fn frozen_declaration(signature: &Value, version: &Value) -> Result<String, &'static str> {
    let (owner, name, kind) = source_identity(signature);
    if owner.is_empty() || name.is_empty() {
        return Err("Routine declaration source is unavailable");
    }
    if version
        .get("reference")
        .is_some_and(|reference| text(reference, "owner") != owner || text(reference, "name") != name)
    {
        return Err("The routine declaration source has no verifiable identity");
    }
    let objects = version["objects"].as_array().ok_or("Routine declaration identity is unavailable")?;
    let mut matching = objects.iter().filter(|row| text(row, "OBJECT_TYPE") == kind);
    let object = matching.next().ok_or("Routine declaration identity is unavailable")?;
    let object_id = text(signature, "objectId");
    if object_id.is_empty()
        || text(object, "OBJECT_ID") != object_id
        || text(object, "STATUS") != "VALID"
        || matching.next().is_some()
    {
        return Err("The routine declaration source has no verifiable identity");
    }
    let rows = version["source"].as_array().ok_or("Routine declaration source is unavailable")?;
    let mut source = String::new();
    for (index, row) in rows.iter().filter(|row| text(row, "TYPE") == kind).enumerate() {
        if text(row, "LINE").parse::<usize>().ok() != Some(index + 1) {
            return Err("Routine declaration source is incomplete");
        }
        let line = row["TEXT"].as_str().ok_or("Routine declaration source is incomplete")?;
        if index > 0 && !source.ends_with('\n') {
            source.push('\n');
        }
        source.push_str(line);
    }
    if source.is_empty() {
        return Err("Routine declaration source is unavailable");
    }
    Ok(source)
}

/// Display defaults from the Agent's verified declaration source without changing execution metadata.
pub(super) fn enrich(preview: &mut Value) {
    enrich_parameters(preview, false);
}

pub(super) fn enrich_debug(preview: &mut Value) {
    enrich_parameters(preview, true);
}

fn enrich_parameters(preview: &mut Value, require_frozen: bool) {
    let payload = preview.as_object_mut().and_then(|object| object.remove("_parameterDefaultSource"));
    let Some(candidates) = preview.get_mut("candidates").and_then(Value::as_array_mut) else {
        return;
    };
    let payload_identity =
        payload.as_ref().map(|payload| (text(payload, "owner"), text(payload, "name"), text(payload, "kind")));
    let mut parsed_sources = HashMap::new();
    for candidate in candidates {
        if require_frozen {
            if let Some(parameters) = candidate.get_mut("parameters").and_then(Value::as_array_mut) {
                for parameter in parameters.iter_mut().filter_map(Value::as_object_mut) {
                    parameter.remove("defaultExpression");
                    parameter.remove("defaultExpressionError");
                }
            }
        }
        let Some(arguments) = candidate["parameters"].as_array() else {
            continue;
        };
        if !arguments.iter().any(|argument| text(argument, "defaulted") == "Y") {
            continue;
        }
        let signature = &candidate["signature"];
        let (owner, name, kind) = source_identity(signature);
        let source = if let Some(version) = signature.get("targetVersion") {
            if signature["signatureVersion"].as_u64() == Some(2) {
                frozen_declaration(signature, version)
            } else {
                Err("Routine declaration source is unavailable")
            }
        } else if payload_identity == Some((owner, name, kind)) && !owner.is_empty() && !name.is_empty() {
            let payload = payload.as_ref().expect("matching declaration payload");
            if let Some(version) = payload.get("targetVersion") {
                frozen_declaration(signature, version)
            } else if require_frozen {
                Err("Routine declaration source is unavailable")
            } else {
                payload["source"].as_str().map(str::to_owned).ok_or("Routine declaration source is unavailable")
            }
        } else {
            Err("Routine declaration source is unavailable")
        };
        let parsed = match source {
            Ok(source) => parsed_sources
                .entry((owner.to_owned(), name.to_owned(), kind.to_owned(), source))
                .or_insert_with_key(|(owner, name, kind, source)| declarations(source, owner, name, kind == "PACKAGE"))
                .as_ref()
                .map_err(Clone::clone),
            Err(error) => Err(error.to_owned()),
        };
        let matched = parsed.as_ref().ok().and_then(|items| {
            let matches: Vec<_> = items
                .iter()
                .filter(|item| {
                    item.name == text(signature, "objectName")
                        && item.kind == text(signature, "objectType")
                        && item.parameters.len() == arguments.len()
                        && item.parameters.iter().zip(arguments).all(|(formal, actual)| {
                            formal.name == text(actual, "name")
                                && formal.mode == text(actual, "mode")
                                && type_matches(formal, actual, signature) != Some(false)
                        })
                })
                .collect();
            (matches.len() == 1
                && matches[0].parameters.iter().zip(arguments).all(|(formal, actual)| {
                    type_matches(formal, actual, signature) == Some(true)
                        && formal.expression.is_some() == (text(actual, "defaulted") == "Y")
                }))
            .then(|| matches[0])
        });
        let Some(parameters) = candidate.get_mut("parameters").and_then(Value::as_array_mut) else {
            continue;
        };
        for (index, parameter) in parameters.iter_mut().enumerate() {
            if text(parameter, "defaulted") != "Y" {
                continue;
            }
            if let Some(fields) = parameter.as_object_mut() {
                fields.remove("defaultExpression");
                fields.remove("defaultExpressionError");
            }
            let expression = matched.and_then(|item| item.parameters[index].expression.as_deref());
            if let Some(expression) = expression {
                parameter["defaultExpression"] = Value::String(expression.into());
            } else {
                parameter["defaultExpressionError"] = Value::String(parsed.as_ref().err().cloned().unwrap_or_else(||
                    "The visible declaration cannot be matched unambiguously to this parameter's dictionary signature".into()));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn preview(source: Option<&str>, data_type: &str) -> Value {
        let argument = json!({"name":"A","mode":"IN","type":data_type,"defaulted":"Y"});
        json!({"_parameterDefaultSource":{"owner":"S","name":"P","kind":"PACKAGE","source":source},"candidates":[{
            "signature":{"schema":"S","objectName":"X","objectType":"PROCEDURE","packageName":"P","arguments":[argument.clone()]},
            "parameters":[argument],"parameterTransport":"implemented"}]})
    }

    #[test]
    fn matches_overload_by_formal_identity_without_changing_signature() {
        let mut value = preview(
            Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 5); PROCEDURE x(a VARCHAR2 DEFAULT 'five'); END;"),
            "VARCHAR2",
        );
        let signature = value["candidates"][0]["signature"].clone();
        enrich(&mut value);
        assert_eq!(value["candidates"][0]["parameters"][0]["defaultExpression"], "'five'");
        assert_eq!(value["candidates"][0]["signature"], signature);
        assert!(value.get("_parameterDefaultSource").is_none());
    }

    #[test]
    fn uses_frozen_typed_source_and_ignores_a_different_source_payload() {
        let mut value = preview(Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 999); END;"), "NUMBER");
        let signature = &mut value["candidates"][0]["signature"];
        signature["objectId"] = json!("1");
        signature["signatureVersion"] = json!(2);
        signature["targetVersion"] = json!({
            "reference": {"owner":"S","name":"P"},
            "objects": [
                {"OBJECT_TYPE":"PACKAGE","OBJECT_ID":"1","STATUS":"VALID"},
                {"OBJECT_TYPE":"PACKAGE BODY","OBJECT_ID":"2","STATUS":"VALID"}
            ],
            "source": [
                {"TYPE":"PACKAGE","LINE":"1","TEXT":"PACKAGE p AS"},
                {"TYPE":"PACKAGE","LINE":"2","TEXT":"PROCEDURE x(a NUMBER DEFAULT /* default */ 5); END;"},
                {"TYPE":"PACKAGE BODY","LINE":"1","TEXT":"PACKAGE BODY p AS PROCEDURE x(a NUMBER DEFAULT 9) IS BEGIN NULL; END; END;"}
            ]
        });
        let signature = signature.clone();
        enrich_debug(&mut value);
        assert_eq!(value["candidates"][0]["parameters"][0]["defaultExpression"], "/* default */ 5");
        assert_eq!(value["candidates"][0]["signature"], signature);
        assert!(value.get("_parameterDefaultSource").is_none());

        let mut invalid = preview(Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 999); END;"), "NUMBER");
        invalid["candidates"][0]["signature"] = signature;
        invalid["candidates"][0]["signature"]["targetVersion"]["source"][1]["LINE"] = json!("3");
        enrich(&mut invalid);
        assert!(invalid["candidates"][0]["parameters"][0]["defaultExpression"].is_null());
    }

    #[test]
    fn legacy_debug_default_requires_the_frozen_objects_exact_identity() {
        for id in ["1", "replaced"] {
            let mut value = preview(Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 999); END;"), "NUMBER");
            value["candidates"][0]["signature"]["objectId"] = json!("1");
            value["_parameterDefaultSource"]["targetVersion"] = json!({
                "reference": {"owner":"S","name":"P"},
                "objects": [{"OBJECT_TYPE":"PACKAGE","OBJECT_ID":id,"STATUS":"VALID"}],
                "source": [{"TYPE":"PACKAGE","LINE":"1","TEXT":"PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 5); END;"}]
            });
            let signature = value["candidates"][0]["signature"].clone();
            enrich_debug(&mut value);
            let expected = if id == "1" { Some("5") } else { None };
            assert_eq!(value["candidates"][0]["parameters"][0]["defaultExpression"].as_str(), expected);
            assert_eq!(value["candidates"][0]["signature"], signature);
            assert_eq!(value["candidates"][0]["parameterTransport"], "implemented");
            assert!(value.get("_parameterDefaultSource").is_none());
        }
    }

    #[test]
    fn debug_ignores_unversioned_source_without_breaking_legacy_preparation() {
        for source in [Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 5); END;"), None] {
            let mut value = preview(source, "NUMBER");
            if source.is_none() {
                value.as_object_mut().unwrap().remove("_parameterDefaultSource");
            }
            let signature = value["candidates"][0]["signature"].clone();
            value["candidates"][0]["parameters"][0]["defaultExpression"] = json!("5");
            enrich_debug(&mut value);
            assert!(value["candidates"][0]["parameters"][0]["defaultExpression"].is_null());
            assert_eq!(value["candidates"][0]["parameterTransport"], "implemented");
            assert_eq!(value["candidates"][0]["signature"], signature);
            assert!(value.get("_parameterDefaultSource").is_none());
        }
    }

    #[test]
    fn ref_cursor_alias_does_not_hide_another_parameters_default() {
        for (owner, name, subname) in [(None, None, None), (Some("SYS"), Some("STANDARD"), Some("SYS_REFCURSOR"))] {
            for declared in ["SYS_REFCURSOR", "SYS.SYS_REFCURSOR", "SYS.STANDARD.SYS_REFCURSOR"] {
                let mut value = cursor_preview(declared, owner, name, subname);
                let signature = value["candidates"][0]["signature"].clone();
                enrich(&mut value);
                assert_eq!(value["candidates"][0]["parameters"][0]["defaultExpression"], "'empty'");
                assert!(value["candidates"][0]["parameters"][0]["defaultExpressionError"].is_null());
                assert_eq!(value["candidates"][0]["signature"], signature);
            }
        }
    }

    #[test]
    fn refuses_other_or_incomplete_cursor_identities() {
        for (owner, name, subname) in [
            (Some("S"), Some("STANDARD"), Some("SYS_REFCURSOR")),
            (Some("OTHER"), Some("SYS_REFCURSOR"), None),
            (Some("SYS"), Some("STANDARD"), None),
            (None, Some("SYS_REFCURSOR"), None),
            (None, None, Some("SYS_REFCURSOR")),
        ] {
            let mut value = cursor_preview("SYS_REFCURSOR", owner, name, subname);
            let signature = value["candidates"][0]["signature"].clone();
            enrich(&mut value);
            assert!(value["candidates"][0]["parameters"][0]["defaultExpression"].is_null());
            assert_eq!(value["candidates"][0]["signature"], signature);
        }
    }

    fn cursor_preview(declared: &str, owner: Option<&str>, name: Option<&str>, subname: Option<&str>) -> Value {
        let mut value = preview(
            Some(&format!("PACKAGE p AS PROCEDURE x(a VARCHAR2 DEFAULT 'empty', r OUT {declared}); END;")),
            "VARCHAR2",
        );
        let cursor = json!({
            "name":"R", "position":2, "sequence":2, "dataLevel":0, "mode":"OUT", "type":"REF CURSOR", "defaulted":"N",
            "typeOwner":owner, "typeName":name, "typeSubname":subname
        });
        value["candidates"][0]["parameters"].as_array_mut().unwrap().push(cursor.clone());
        value["candidates"][0]["signature"]["arguments"].as_array_mut().unwrap().push(cursor);
        value
    }

    #[test]
    fn package_constant_case_keeps_following_overloads_visible() {
        let mut value = preview(
            Some("PACKAGE p AS n CONSTANT NUMBER := CASE WHEN 1=1 THEN 1 ELSE 0 END; PROCEDURE x(a NUMBER DEFAULT 5); END p;"),
            "NUMBER",
        );
        enrich(&mut value);
        assert_eq!(value["candidates"][0]["parameters"][0]["defaultExpression"], "5");

        let mut ambiguous = preview(
            Some("PACKAGE p AS n CONSTANT NUMBER := CASE WHEN 1=1 THEN 1 ELSE 0 END; PROCEDURE x(a NUMBER DEFAULT 5); PROCEDURE x(a t.a%TYPE DEFAULT 6); END p;"),
            "NUMBER",
        );
        enrich(&mut ambiguous);
        assert!(ambiguous["candidates"][0]["parameters"][0]["defaultExpression"].is_null());
    }

    #[test]
    fn unavailable_or_ambiguous_defaults_keep_candidate_capability() {
        for source in [
            None,
            Some(""),
            Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 1); PROCEDURE x(a NUMBER DEFAULT 2); END;"),
            Some("PACKAGE p AS PROCEDURE x(a t.a%TYPE DEFAULT 3); END;"),
            Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 1); PROCEDURE x(a numeric_alias DEFAULT 2); END;"),
            Some(r#"PACKAGE p AS PROCEDURE x(a "NUMBER" DEFAULT 3); END;"#),
        ] {
            let mut value = preview(source, "NUMBER");
            enrich(&mut value);
            assert_eq!(value["candidates"][0]["parameterTransport"], "implemented");
            assert!(value["candidates"][0]["parameters"][0]["defaultExpression"].is_null());
            assert!(value["candidates"][0]["parameters"][0]["defaultExpressionError"].is_string());
        }
    }

    #[test]
    fn never_uses_another_candidate_identity_or_routine_kind() {
        for (field, value) in
            [("schema", "OTHER"), ("packageName", "OTHER"), ("objectType", "FUNCTION"), ("objectName", "OTHER")]
        {
            let mut value_json = preview(Some("PACKAGE p AS PROCEDURE x(a NUMBER DEFAULT 5); END;"), "NUMBER");
            value_json["candidates"][0]["signature"][field] = json!(value);
            enrich(&mut value_json);
            assert!(value_json["candidates"][0]["parameters"][0]["defaultExpression"].is_null());
        }
    }
}

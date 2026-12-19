use super::database_export::DatabaseExportSelectedObject;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExportFileRole {
    Definition,
    Data,
    PostData,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedExportFile {
    pub path: String,
    pub role: ExportFileRole,
    /// A combined package file has the declaration first, then the body.
    pub objects: Vec<DatabaseExportSelectedObject>,
}

#[derive(Debug, Clone, Copy)]
pub struct ExportFileOptions {
    pub include_structure: bool,
    pub include_data: bool,
    pub include_objects: bool,
    pub omit_source_schema: bool,
    pub merge_package_body: bool,
}

fn portable_component(value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Err("Export file names require a non-empty object and Schema name".into());
    }
    let trailing = value.trim_end_matches(['.', ' ']).len();
    let first_part = value.split('.').next().unwrap_or_default().trim_end_matches(' ').to_ascii_uppercase();
    let reserved = matches!(first_part.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ["COM", "LPT"].iter().any(|prefix| {
            first_part.strip_prefix(*prefix).is_some_and(|suffix| {
                matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            })
        });
    let mut result = String::new();
    for (index, ch) in value.char_indices() {
        if (index == 0 && reserved)
            || index >= trailing
            || ch.is_control()
            || matches!(ch, '%' | '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            let mut bytes = [0; 4];
            for byte in ch.encode_utf8(&mut bytes).as_bytes() {
                write!(&mut result, "%{byte:02X}").expect("writing to String");
            }
        } else {
            result.push(ch);
        }
    }
    if result.encode_utf16().count() > 255 {
        return Err("An export path component exceeds 255 UTF-16 code units".into());
    }
    Ok(result)
}

pub(super) fn object_kind(kind: &str) -> Result<String, String> {
    let kind = kind.trim().to_ascii_uppercase().replace(' ', "_");
    match kind.as_str() {
        "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "PROCEDURE" | "FUNCTION" | "SEQUENCE" | "PACKAGE" | "PACKAGE_BODY"
        | "TYPE" | "EXTENSION" | "TRIGGER" | "EVENT" => Ok(kind),
        _ => Err(format!("Unsupported export object type: {kind}")),
    }
}

pub fn plan_export_files(
    schema: &str,
    objects: &[DatabaseExportSelectedObject],
    options: ExportFileOptions,
) -> Result<Vec<PlannedExportFile>, String> {
    let schema_dir = portable_component(schema)?;
    let mut files = Vec::<PlannedExportFile>::new();
    let mut paths = HashMap::<String, usize>::new();
    let mut identities = HashSet::new();
    for input in objects {
        let kind = object_kind(&input.object_type)?;
        let raw_signature = input.signature.as_deref().map(str::trim).filter(|signature| !signature.is_empty());
        if !identities.insert((kind.clone(), input.name.as_str(), raw_signature)) {
            continue;
        }
        let is_package = matches!(kind.as_str(), "PACKAGE" | "PACKAGE_BODY");
        let directory = if is_package { "PACKAGE" } else { &kind };
        let name = portable_component(&input.name)?;
        let prefix = if options.omit_source_schema { String::new() } else { format!("{schema_dir}.") };
        let signature = raw_signature.map(portable_component).transpose()?;
        let stem = match signature {
            Some(signature) => format!("{prefix}{name}~{signature}"),
            None => format!("{prefix}{name}"),
        };
        let object = DatabaseExportSelectedObject {
            object_type: kind.clone(),
            name: input.name.clone(),
            signature: raw_signature.map(str::to_owned),
        };
        let definition_suffix = if is_package && options.merge_package_body {
            ".sql"
        } else if kind == "PACKAGE" {
            "-spec.sql"
        } else if kind == "PACKAGE_BODY" {
            "-body.sql"
        } else {
            "-schema.sql"
        };
        for (enabled, role, suffix) in [
            (
                if kind == "TABLE" { options.include_structure } else { options.include_objects },
                ExportFileRole::Definition,
                definition_suffix,
            ),
            (options.include_data && kind == "TABLE", ExportFileRole::Data, ".sql"),
        ] {
            if !enabled {
                continue;
            }
            let file_name = format!("{stem}{suffix}");
            if file_name.encode_utf16().count() > 255 {
                return Err(format!("Export file name is too long: {file_name}"));
            }
            let path = format!("{schema_dir}/{directory}/{file_name}");
            let key = path.to_uppercase();
            if let Some(index) = paths.get(&key) {
                let existing = &mut files[*index];
                let first = &existing.objects[0];
                if is_package
                    && options.merge_package_body
                    && existing.path == path
                    && first.name == object.name
                    && first.signature == object.signature
                    && first.object_type != object.object_type
                    && existing.objects.len() == 1
                {
                    if kind == "PACKAGE" {
                        existing.objects.insert(0, object.clone());
                    } else {
                        existing.objects.push(object.clone());
                    }
                    continue;
                }
                return Err(format!(
                    "Export file path collision: {} ({}) and {} ({}) both map to {path}",
                    first.name, first.object_type, object.name, object.object_type
                ));
            }
            paths.insert(key, files.len());
            files.push(PlannedExportFile { path, role, objects: vec![object.clone()] });
        }
    }
    if files.is_empty() {
        return Err("No selected objects can be exported with the selected content".into());
    }
    Ok(files)
}

/// Reserve the final script during preview, before reading potentially large table DDL.
/// Its two-component path cannot collide with any three-component object path.
pub(super) fn plan_postgres_restore(files: &mut Vec<PlannedExportFile>) -> Result<(), String> {
    let tables = files
        .iter()
        .filter(|file| file.role == ExportFileRole::Definition)
        .flat_map(|file| file.objects.iter())
        .filter(|object| object.object_type == "TABLE")
        .cloned()
        .collect::<Vec<_>>();
    if tables.is_empty() {
        return Ok(());
    }
    files.sort_by_key(|file| match file.objects[0].object_type.as_str() {
        "EXTENSION" => 0,
        "TYPE" => 1,
        "SEQUENCE" => 2,
        _ => 3,
    });
    let (directory, _) = files[0].path.split_once('/').ok_or("Missing export schema directory")?;
    files.push(PlannedExportFile {
        path: format!("{directory}/POST_DATA.sql"),
        role: ExportFileRole::PostData,
        objects: tables,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn object(kind: &str, name: &str) -> DatabaseExportSelectedObject {
        DatabaseExportSelectedObject { object_type: kind.into(), name: name.into(), signature: None }
    }

    fn options() -> ExportFileOptions {
        ExportFileOptions {
            include_structure: true,
            include_data: true,
            include_objects: true,
            omit_source_schema: false,
            merge_package_body: false,
        }
    }

    #[test]
    fn plans_independent_table_definition_and_data() {
        let objects = [object("TABLE", "INVOICE"), object("VIEW", "TOTALS")];
        let files = plan_export_files("APP_BILLING", &objects, options()).unwrap();
        assert_eq!(
            files.iter().map(|file| (file.path.as_str(), file.role)).collect::<Vec<_>>(),
            [
                ("APP_BILLING/TABLE/APP_BILLING.INVOICE-schema.sql", ExportFileRole::Definition),
                ("APP_BILLING/TABLE/APP_BILLING.INVOICE.sql", ExportFileRole::Data),
                ("APP_BILLING/VIEW/APP_BILLING.TOTALS-schema.sql", ExportFileRole::Definition),
            ]
        );
        let data = plan_export_files(
            "APP_BILLING",
            &objects,
            ExportFileOptions {
                include_structure: false,
                include_objects: false,
                omit_source_schema: true,
                ..options()
            },
        )
        .unwrap();
        assert_eq!(data.len(), 1);
        assert_eq!(data[0].path, "APP_BILLING/TABLE/INVOICE.sql");
    }

    #[test]
    fn package_merge_keeps_exact_selection_and_orders_declaration_before_body() {
        let body = object("PACKAGE BODY", "BILLING");
        let spec = object("PACKAGE", "BILLING");
        let merge = ExportFileOptions { merge_package_body: true, ..options() };
        let selected = plan_export_files("APP", std::slice::from_ref(&body), merge).unwrap();
        assert_eq!(selected[0].path, "APP/PACKAGE/APP.BILLING.sql");
        assert_eq!(selected[0].objects.len(), 1);
        assert_eq!(selected[0].objects[0].object_type, "PACKAGE_BODY");
        let combined = plan_export_files("APP", &[body.clone(), spec.clone()], merge).unwrap();
        assert_eq!(combined.len(), 1);
        assert_eq!(
            combined[0].objects.iter().map(|o| o.object_type.as_str()).collect::<Vec<_>>(),
            ["PACKAGE", "PACKAGE_BODY"]
        );
        let separate = plan_export_files("APP", &[spec, body], options()).unwrap();
        assert_eq!(separate[0].path, "APP/PACKAGE/APP.BILLING-spec.sql");
        assert_eq!(separate[1].path, "APP/PACKAGE/APP.BILLING-body.sql");
    }

    #[test]
    fn escapes_portability_hazards_and_rejects_case_collisions() {
        let files = plan_export_files("CON", &[object("TABLE", "../A%2F. ")], options()).unwrap();
        assert_eq!(files[0].path, "%43ON/TABLE/%43ON...%2FA%252F%2E%20-schema.sql");
        let error =
            plan_export_files("APP", &[object("TABLE", "Orders"), object("TABLE", "ORDERS")], options()).unwrap_err();
        assert!(error.contains("path collision"));
    }

    #[test]
    fn routine_overloads_plan_separate_files() {
        let first = DatabaseExportSelectedObject { signature: Some("integer".into()), ..object("FUNCTION", "f") };
        let second = DatabaseExportSelectedObject { signature: Some("text".into()), ..first.clone() };
        let files = plan_export_files("APP", &[first, second], options()).unwrap();
        assert_ne!(files[0].path, files[1].path);
    }
}

//! The methods of `dbx_viva_call`. A module of the application adds its own here and
//! implements them in a file of its own.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;

use crate::query;
use crate::session::Session;
use crate::settings::Nothing;

pub(crate) fn dispatch(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    match method {
        "query.run" => with(params, |request| session.user_query(request)),
        "query.count" => with(params, |request| session.count(request)),
        "query.describe" => with(params, |request| session.describe(request)),
        "grid.extract" => with(params, query::extract),
        "grid.preview" => with(params, |request| session.preview_save(request)),
        "grid.save" => with(params, |request| session.save(request)),
        "editor.format" => with(params, |request| session.format_sql(request)),
        "editor.cancelScript" => with(params, |task| session.cancel_script(task)),
        "editor.prepare" => with(params, |request| session.prepare_sql(request)),
        "editor.parameters" => with(params, |request| session.sql_parameters(request)),
        "editor.questions" => with(params, |script| session.questions(script)),
        "editor.unlockWrites" => with(params, |request| session.unlock_writes(request)),
        "export.run" => with(params, |request| session.export(request)),
        "export.progress" => with(params, |export| session.export_progress(export)),
        "export.cancel" => with(params, |export| session.cancel_export(export)),
        "editor.statements" => with(params, |script| session.statements(script)),
        "editor.objects" => with(params, |target| session.relations(target)),
        "editor.columns" => with(params, |table| session.table_columns(table)),
        "connections.saved" => with(params, |_: Nothing| session.saved_connections()),
        "connections.open" => with(params, |_: Nothing| session.open_connections()),
        "connections.draft" => with(params, |request| session.connection_draft(request)),
        "connections.save" => with(params, |request| session.save_connection(request)),
        "connections.delete" => with(params, |request| session.delete_connection(request)),
        "connections.connect" => with(params, |request| session.connect(request)),
        "connections.test" => with(params, |request| session.test_connection(request)),
        "history.search" => with(params, |request| session.search_history(request)),
        "history.connections" => with(params, |_: Nothing| session.history_connections()),
        "history.delete" => with(params, |request| session.delete_history(request)),
        "history.clear" => with(params, |request| session.clear_history(request)),
        "library.load" => with(params, |_: Nothing| session.library()),
        "library.save" => with(params, |request| session.save_library(request)),
        "library.deleteFile" => with(params, |request| session.delete_saved_file(request)),
        "library.deleteFolder" => with(params, |request| session.delete_saved_folder(request)),
        "settings.load" => with(params, |_: Nothing| session.preferences()),
        "settings.update" => with(params, |patch| session.update_preferences(patch)),
        "appearance.load" => with(params, |_: Nothing| session.appearance()),
        "appearance.update" => with(params, |patch| session.update_appearance(patch)),
        "quick.tables" => with(params, |search| session.find_tables(search)),
        "quick.columns" => with(params, |search| session.find_columns(search)),
        "search.structure" => with(params, |target| session.searches_structure(target)),
        "search.tables" => with(params, |target| session.search_tables(target)),
        "search.table" => with(params, |search| session.search_table(search)),
        "search.stop" => with(params, |stop| session.stop_search(stop)),
        "tree.profile" => with(params, |target| session.tree_profile(target)),
        "tree.databases" => with(params, |target| session.tree_databases(target)),
        "tree.schemas" => with(params, |target| session.tree_schemas(target)),
        "tree.objects" => with(params, |request| session.tree_objects(request)),
        "tree.columns" => with(params, |request| session.tree_columns(request)),
        "tree.indexes" => with(params, |request| session.tree_indexes(request)),
        "tree.foreignKeys" => with(params, |request| session.tree_foreign_keys(request)),
        "tree.constraints" => with(params, |request| session.tree_constraints(request)),
        "tree.triggers" => with(params, |request| session.tree_triggers(request)),
        "tree.extensions" => with(params, |target| session.tree_extensions(target)),
        "tree.eventTriggers" => with(params, |target| session.tree_event_triggers(target)),
        "tree.type" => with(params, |request| session.tree_type(request)),
        "tree.select" => with(params, |request| session.tree_select(request)),
        "tree.ddl" => with(params, |request| session.tree_ddl(request)),
        "tree.alter" => with(params, |request| session.tree_alter(request)),
        "tree.disconnect" => with(params, |target| session.disconnect(target)),
        "table.open" => with(params, |request| session.open_table(request)),
        "table.overview" => with(params, |request| session.table_overview(request)),
        "table.rows" => with(params, |request| session.table_rows(request)),
        "table.structure" => with(params, |request| session.table_structure(request)),
        "table.planChange" => with(params, |draft| session.plan_table_change(draft)),
        "table.alter" => with(params, |request| session.alter_table(request)),
        "table.filter" => with(params, |request| session.table_filter(request)),
        "table.values" => with(params, |request| session.table_values(request)),
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

/// Decode the parameters of a method, run it and encode what it returns.
fn with<P: DeserializeOwned, T: Serialize>(
    params: &str,
    operation: impl FnOnce(P) -> Result<T, String>,
) -> Result<Box<RawValue>, String> {
    let params = serde_json::from_str(params).map_err(|error| format!("Invalid parameters: {error}"))?;
    serde_json::value::to_raw_value(&operation(params)?).map_err(|error| error.to_string())
}

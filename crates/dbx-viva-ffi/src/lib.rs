use std::ffi::{CStr, CString, c_char};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::ptr;
use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::data::grid_clipboard_guard::neutralize_spreadsheet_formulas;
use dbx_core::data_grid_extractors::extract_data_grid_selection;
use dbx_core::db::{ColumnInfo, IndexInfo, QueryResult};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::models::connection::DatabaseType;
use dbx_core::persistence::storage::Storage;
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed};
use dbx_core::query_result_sql::{
    QueryPagination, QueryPaginationExecutionPlanOptions, build_query_pagination_execution_plan,
};
use dbx_core::schema::{get_columns_core, list_indexes_core};
use dbx_core::sql_editability::{QueryEditability, analyze_editable_query_editability};
use serde::{Deserialize, Serialize};
use tokio::runtime::Runtime;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenOptions {
    state_dir: PathBuf,
    database: String,
    connection: ConnectionConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryRequest {
    sql: String,
    /// Rows on the first page. Without it the statement runs as written.
    #[serde(default)]
    page_size: Option<usize>,
}

/// A query result with the statement that produced it, which pagination may have
/// changed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QueryPage {
    executed_sql: String,
    query: Box<QueryResult>,
}

/// What a result grid needs to know about the table a query reads.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResultSource {
    editability: QueryEditability,
    columns: Vec<ColumnInfo>,
    indexes: Vec<IndexInfo>,
}

pub struct Session {
    state: Arc<AppState>,
    runtime: Runtime,
    connection_id: String,
    database_type: DatabaseType,
    database: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Reply<T> {
    Result { result: T },
    Error { error: String },
}

impl Session {
    fn open(options: OpenOptions) -> Result<Self, String> {
        if !options.state_dir.is_absolute() {
            return Err("DBX state directory must be an absolute path".into());
        }
        if options.connection.id.trim().is_empty() || options.database.trim().is_empty() {
            return Err("A connection ID and database are required".into());
        }
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            // DBX connection and driver futures can exceed Tokio's default stack size.
            .thread_stack_size(8 * 1024 * 1024)
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let config = options.connection.canonicalized();
        let connection_id = config.id.clone();
        let database_type = config.db_type;
        let state_dir = options.state_dir;
        let init = runtime.spawn(async move {
            std::fs::create_dir_all(&state_dir).map_err(|error| error.to_string())?;
            let storage = Storage::open(&state_dir.join("dbx.db")).await?;
            let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
                storage,
                state_dir.join("plugins"),
                state_dir.join("agents"),
                env!("CARGO_PKG_VERSION"),
            );
            state.configs.write().await.insert(config.id.clone(), config);
            Ok::<_, String>(state)
        });
        let state = Arc::new(runtime.block_on(init).map_err(|error| error.to_string())??);
        Ok(Self { runtime, state, connection_id, database_type, database: options.database })
    }

    fn query(&self, request: QueryRequest) -> Result<QueryPage, String> {
        if request.sql.trim().is_empty() {
            return Err("Enter a SQL statement".into());
        }
        let sql = match request.page_size {
            Some(limit) => {
                let plan = build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
                    query_base_sql: request.sql.clone(),
                    sql: request.sql,
                    database_type: Some(self.database_type),
                    pagination: QueryPagination { limit, offset: 0, session_id: None },
                    use_agent_cursor: false,
                    first_page_uses_actual_sql: false,
                    force_agent_cursor: false,
                    execution_hint: None,
                    server_version: None,
                    server_comment: None,
                });
                match plan.pagination_error {
                    Some(error) => return Err(error),
                    None => plan.sql_to_execute,
                }
            }
            None => request.sql,
        };
        let options =
            QueryExecutionOptions { max_rows: request.page_size, fetch_size: request.page_size, ..Default::default() };
        let state = Arc::clone(&self.state);
        let connection_id = self.connection_id.clone();
        let database = self.database.clone();
        let executed_sql = sql.clone();
        let task = self.runtime.spawn(async move {
            // The web client's entry point, so the server receives the same text.
            let results = execute_multi_core_with_options_for_client_typed(
                &state,
                &connection_id,
                &database,
                &sql,
                None,
                None,
                options,
            )
            .await
            .map_err(|error| error.into_legacy_string())?;
            // A failed statement comes back as a result that shows its error.
            if let Some(failed) = results.iter().find(|item| item.execution_error) {
                return Err(match failed.result.rows.first().and_then(|row| row.first()) {
                    Some(serde_json::Value::String(message)) => message.clone(),
                    _ => "The statement failed".into(),
                });
            }
            let shown = results.into_iter().rfind(|item| !item.server_message);
            shown.map(|item| item.result).ok_or_else(|| "The statement returned no result".to_string())
        });
        let query = self.runtime.block_on(task).map_err(|error| error.to_string())??;
        Ok(QueryPage { executed_sql, query: Box::new(query) })
    }

    fn describe(&self, sql: &str) -> Result<ResultSource, String> {
        let editability = analyze_editable_query_editability(sql);
        let Some(source) = editability.analysis.as_ref().filter(|source| !source.multi_source) else {
            return Ok(ResultSource { editability, columns: Vec::new(), indexes: Vec::new() });
        };
        let schema = source.schema.clone().unwrap_or_default();
        let table = source.table_name.clone();
        let state = Arc::clone(&self.state);
        let connection_id = self.connection_id.clone();
        let database = self.database.clone();
        let task = self.runtime.spawn(async move {
            let columns = get_columns_core(&state, &connection_id, &database, &schema, &table).await?;
            // The grid only marks indexed columns with them, so a server that does
            // not list indexes still gives an editable result.
            let indexes =
                list_indexes_core(&state, &connection_id, &database, &schema, &table).await.unwrap_or_default();
            Ok::<_, String>((columns, indexes))
        });
        let (columns, indexes) = self.runtime.block_on(task).map_err(|error| error.to_string())??;
        Ok(ResultSource { editability, columns, indexes })
    }

    fn close(self) {
        let state = Arc::clone(&self.state);
        let connection_id = self.connection_id.clone();
        let task = self.runtime.spawn(async move {
            state.remove_connection_pools(&connection_id).await;
        });
        let _ = self.runtime.block_on(task);
    }
}

fn guard<T>(operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(operation)).unwrap_or_else(|_| Err("DBX Rust core panicked".into()))
}

fn write_reply<T: Serialize>(reply: Reply<T>, size: &mut usize) -> *mut c_char {
    let Ok(bytes) = serde_json::to_vec(&reply) else {
        return ptr::null_mut();
    };
    let Ok(response) = CString::new(bytes) else {
        return ptr::null_mut();
    };
    *size = response.as_bytes().len();
    response.into_raw()
}

#[unsafe(no_mangle)]
pub extern "C" fn dbx_viva_abi_version() -> u32 {
    2
}

/// # Safety
/// Writable out parameters must be live and disjoint. A non-null options
/// pointer must reference a NUL-terminated string for the duration of the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_open(
    options: *const c_char,
    session: *mut *mut Session,
    size: *mut usize,
) -> *mut c_char {
    let (Some(session), Some(size)) = (unsafe { session.as_mut() }, unsafe { size.as_mut() }) else {
        return ptr::null_mut();
    };
    *session = ptr::null_mut();
    *size = 0;
    let result = guard(|| {
        if options.is_null() {
            return Err("DBX session options are required".into());
        }
        let options = unsafe { CStr::from_ptr(options) };
        let options = serde_json::from_slice(options.to_bytes())
            .map_err(|error| format!("Invalid DBX session options: {error}"))?;
        Session::open(options)
    });
    match result {
        Ok(context) => {
            *session = Box::into_raw(Box::new(context));
            ptr::null_mut()
        }
        Err(error) => write_reply(Reply::<()>::Error { error }, size),
    }
}

/// Run `operation` with a UTF-8 argument and serialize its reply.
///
/// # Safety
/// As for `dbx_viva_extract`.
unsafe fn reply_to<T: Serialize>(
    input: *const c_char,
    size: *mut usize,
    operation: impl FnOnce(&str) -> Result<T, String>,
) -> *mut c_char {
    let Some(size) = (unsafe { size.as_mut() }) else {
        return ptr::null_mut();
    };
    *size = 0;
    let result = guard(|| {
        if input.is_null() {
            return Err("A request is required".into());
        }
        operation(unsafe { CStr::from_ptr(input) }.to_str().map_err(|error| error.to_string())?)
    });
    match result {
        Ok(result) => write_reply(Reply::Result { result }, size),
        Err(error) => write_reply(Reply::<()>::Error { error }, size),
    }
}

/// `reply_to` for an operation on a session.
///
/// # Safety
/// As for `dbx_viva_query`.
unsafe fn call<T: Serialize>(
    session: *const Session,
    input: *const c_char,
    size: *mut usize,
    operation: impl FnOnce(&Session, &str) -> Result<T, String>,
) -> *mut c_char {
    unsafe { reply_to(input, size, |input| operation(session.as_ref().ok_or("DBX session is not open")?, input)) }
}

/// # Safety
/// The session must be live through this call. A non-null request pointer must
/// reference a NUL-terminated string. The size pointer must be writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_query(
    session: *const Session,
    request: *const c_char,
    size: *mut usize,
) -> *mut c_char {
    unsafe {
        call(session, request, size, |session, request| {
            session.query(serde_json::from_str(request).map_err(|error| format!("Invalid query request: {error}"))?)
        })
    }
}

/// # Safety
/// As for `dbx_viva_query`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_describe(
    session: *const Session,
    sql: *const c_char,
    size: *mut usize,
) -> *mut c_char {
    unsafe { call(session, sql, size, |session, sql| session.describe(sql)) }
}

/// Render selected cells as text, as copying them from the web grid does. It needs no
/// session.
///
/// # Safety
/// A non-null request pointer must reference a NUL-terminated string. The size
/// pointer must be writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_extract(request: *const c_char, size: *mut usize) -> *mut c_char {
    unsafe {
        reply_to(request, size, |request| {
            let request = serde_json::from_str(request).map_err(|error| format!("Invalid copy request: {error}"))?;
            // A cell pasted into a spreadsheet must not run as a formula.
            extract_data_grid_selection(neutralize_spreadsheet_formulas(request)).map_err(|error| error.message)
        })
    }
}

/// # Safety
/// Release only a live session from dbx_viva_open, once, with no other calls
/// using it. Null is permitted.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_close(session: *mut Session) {
    if !session.is_null() {
        let _ = guard(|| {
            let session = unsafe { Box::from_raw(session) };
            session.close();
            Ok(())
        });
    }
}

/// # Safety
/// Release only a live string from this library, once. Null is permitted.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_free(response: *mut c_char) {
    if !response.is_null() {
        drop(unsafe { CString::from_raw(response) });
    }
}

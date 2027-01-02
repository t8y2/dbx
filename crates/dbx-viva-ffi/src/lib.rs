//! The C ABI of dbx-core for the Viva desktop client. See `include/dbx_viva.h`.

mod accounts;
mod accounts_olap;
mod admin;
mod ai;
mod ai_context;
mod ai_files;
mod ai_history;
mod ai_import;
mod ai_mentions;
mod ai_search;
mod ai_templates;
mod attached;
mod backups;
mod bookmarks;
mod bundles;
mod compare;
mod connections;
mod consul;
mod diagnostics;
mod diagram;
mod docs;
mod drivers;
mod editor;
mod elastic;
mod elastic_documents;
mod elastic_editor;
mod errors;
mod etcd;
mod events;
mod explain;
mod explain_readers;
mod export;
mod export_inserts;
mod export_tables;
mod file_search;
mod foreign;
mod formats;
mod graph;
mod graph_edit;
mod groups;
mod hbase;
mod history;
mod hosted;
mod import;
mod influx;
mod kv;
mod library;
mod linked_servers;
mod liveness;
mod mcp;
mod mcp_http;
mod meili;
mod methods;
mod mongo;
mod mongo_documents;
mod mongo_export;
mod mongo_files;
mod mongo_forms;
mod mongo_gridfs;
mod mongo_script;
mod mongo_shell;
mod mq;
mod mq_script;
mod mqtt;
mod nacos;
mod objects;
mod oracle;
mod package_members;
mod partiql;
mod passwords;
mod plugin_ai;
mod plugin_codecs;
mod plugin_connections;
mod plugin_files;
mod plugin_icons;
mod plugin_pages;
mod plugin_storage;
mod plugins;
mod prompts;
mod query;
mod quick;
mod quick_source;
mod redis;
mod redis_editor;
mod result_filter;
mod result_transfer;
mod roles;
mod routines;
mod safety;
mod salesforce;
mod save;
mod script;
mod search;
mod sequence;
mod server;
mod session;
mod settings;
mod solr;
mod source;
mod sql_file;
mod ssh_keys;
mod statements;
mod stores;
mod sync;
mod table;
mod table_filter;
mod table_structure;
mod table_structure_agents;
mod table_structure_mssql;
mod table_structure_mysql;
mod table_structure_rules;
mod tables;
mod tasks;
mod timeouts;
mod trace;
mod transactions;
mod transfer;
mod tree;
mod tunnels;
mod updates;
mod vectors;
mod visible_schemas;
mod window_choices;

use std::ffi::{CStr, CString, c_char};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;

use serde::Serialize;
use serde_json::value::RawValue;

pub use session::Session;

#[derive(Serialize)]
#[serde(untagged)]
enum Reply {
    Result { result: Box<RawValue> },
    Error { error: String },
}

fn guard<T>(operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(operation)).unwrap_or_else(|_| Err("DBX Rust core panicked".into()))
}

fn write_reply(reply: Reply, size: &mut usize) -> *mut c_char {
    let Ok(bytes) = serde_json::to_vec(&reply) else {
        return ptr::null_mut();
    };
    let Ok(response) = CString::new(bytes) else {
        return ptr::null_mut();
    };
    *size = response.as_bytes().len();
    response.into_raw()
}

/// # Safety
/// A non-null pointer must reference a NUL-terminated string that outlives `'a`.
unsafe fn argument<'a>(text: *const c_char, missing: &str) -> Result<&'a str, String> {
    if text.is_null() {
        return Err(missing.into());
    }
    unsafe { CStr::from_ptr(text) }.to_str().map_err(|error| error.to_string())
}

#[unsafe(no_mangle)]
pub extern "C" fn dbx_viva_abi_version() -> u32 {
    3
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
        let options = unsafe { argument(options, "DBX session options are required") }?;
        let options = serde_json::from_str(options).map_err(|error| format!("Invalid DBX session options: {error}"))?;
        Session::open(options)
    });
    match result {
        Ok(context) => {
            *session = Box::into_raw(Box::new(context));
            ptr::null_mut()
        }
        Err(error) => write_reply(Reply::Error { error }, size),
    }
}

/// # Safety
/// The session must be live through this call. Non-null method and parameter
/// pointers must reference NUL-terminated strings. The size pointer must be writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dbx_viva_call(
    session: *const Session,
    method: *const c_char,
    params: *const c_char,
    size: *mut usize,
) -> *mut c_char {
    let Some(size) = (unsafe { size.as_mut() }) else {
        return ptr::null_mut();
    };
    *size = 0;
    let result = guard(|| {
        let session = unsafe { session.as_ref() }.ok_or("DBX session is not open")?;
        let method = unsafe { argument(method, "A method is required") }?;
        let params = unsafe { argument(params, "Parameters are required") }?;
        methods::dispatch(session, method, params)
    });
    let reply = match result {
        Ok(result) => Reply::Result { result: errors::readable_result(result) },
        Err(error) => Reply::Error { error: errors::readable(error) },
    };
    write_reply(reply, size)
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

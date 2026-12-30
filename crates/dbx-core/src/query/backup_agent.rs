//! Consistent scheduled exports on a dedicated, non-reconnecting agent session.
use super::{
    agent_execute_query_page_params, agent_fetch_query_page_params, canceled_error, db, is_canceled, CancellationToken,
    DatabaseType, Duration, QueryExecutionOptions, AGENT_PROTOCOL_MAX_ROWS,
};
use serde_json::Value;

// Leave room for the JDBC driver's one-row lookahead. Reaching the ceiling
// invalidates a backup, including on older drivers that omit "truncated".
const MAX_BACKUP_ROWS: usize = AGENT_PROTOCOL_MAX_ROWS - 1;

pub(super) fn confirm_transaction(receipt: &Value) -> Result<(), String> {
    if receipt.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err("The driver did not confirm the backup transaction operation".into());
    }
    Ok(())
}

pub(super) fn snapshot_sql(kind: Option<DatabaseType>, receipt: &Value) -> Result<&'static str, String> {
    confirm_transaction(receipt)?;
    match kind {
        Some(DatabaseType::Kingbase) => Ok("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY"),
        Some(DatabaseType::Dameng) if receipt.get("manualTransactionPinned").and_then(Value::as_bool) == Some(true) => {
            Ok("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
        }
        Some(DatabaseType::Dameng) => Err("Update the Dameng driver to use a pinned backup transaction".into()),
        _ => Err("This agent does not support consistent backup snapshots".into()),
    }
}

// DM may supply hex as text, and Kingbase may return printable bytes as
// plain text. The generic SQL literal writer cannot reconstruct these values.
pub(crate) fn validate_column_type(name: &str) -> Result<(), String> {
    let upper = name.trim().to_ascii_uppercase();
    let base = upper.split(['(', '[']).next().unwrap_or_default().trim();
    let base = base.rsplit('.').next().unwrap_or_default().trim_matches('"');
    if matches!(
        base,
        "BINARY"
            | "BINARY VARYING"
            | "VARBINARY"
            | "LONGVARBINARY"
            | "LONG VARBINARY"
            | "BLOB"
            | "TINYBLOB"
            | "MEDIUMBLOB"
            | "LONGBLOB"
            | "BFILE"
            | "BYTEA"
            | "_BYTEA"
            | "RAW"
            | "LONG RAW"
            | "IMAGE"
    ) {
        return Err(format!("Cannot safely export binary column type {name} in a scheduled SQL backup"));
    }
    Ok(())
}

// Unlike interactive results, missing paging flags must not silently turn
// a partial response into a successful final page.
#[derive(serde::Deserialize, Clone)]
struct BackupPage {
    columns: Vec<String>,
    column_types: Vec<String>,
    rows: Vec<Vec<Value>>,
    truncated: bool,
    has_more: bool,
    session_id: Option<String>,
    large_value_cells: Option<Vec<Value>>,
    raw_blob_cells: Option<Vec<Value>>,
}

#[derive(Default)]
struct BackupCursor {
    session: Option<String>,
    columns: Vec<String>,
    total: usize,
}

impl BackupCursor {
    fn check_page(&mut self, page: &BackupPage) -> Result<(), String> {
        if page.truncated || self.total.saturating_add(page.rows.len()) >= MAX_BACKUP_ROWS {
            return Err("The driver truncated a backup result".into());
        }
        if page.columns.is_empty()
            || (!self.columns.is_empty() && page.columns != self.columns)
            || page.rows.iter().any(|row| row.len() != page.columns.len())
        {
            return Err("Backup cursor lost its result columns".into());
        }
        for ty in &page.column_types {
            validate_column_type(ty)?;
        }
        if page.rows.iter().flatten().any(|v| v.get("$binary").is_some()) {
            return Err("Cannot safely export a binary value in a scheduled SQL backup".into());
        }
        if page.large_value_cells.as_ref().is_some_and(|cells| !cells.is_empty())
            || page.raw_blob_cells.as_ref().is_some_and(|cells| !cells.is_empty())
        {
            return Err("The backup driver returned deferred or binary cells".into());
        }
        if self.columns.is_empty() {
            self.columns.clone_from(&page.columns);
        }
        if !page.has_more && page.session_id.is_some() {
            return Err("Backup cursor is still open on the final page".into());
        }
        if page.has_more && (page.rows.is_empty() || page.session_id.as_deref().is_none_or(|id| id.trim().is_empty())) {
            return Err("The backup cursor cannot advance".into());
        }
        if let (Some(previous), Some(next)) = (&self.session, &page.session_id) {
            if previous != next {
                return Err("The backup cursor changed during the export".into());
            }
        }
        if page.has_more {
            self.session.clone_from(&page.session_id);
        }
        self.total += page.rows.len();
        Ok(())
    }
}

pub(super) async fn stream(
    client: &db::agent_driver::PooledAgentClient,
    sql: &str,
    batch_size: usize,
    timeout: Option<Duration>,
    canceled: Option<CancellationToken>,
    on_batch: &mut (impl FnMut(Vec<Vec<Value>>) -> Result<(), String> + Send),
) -> Result<u64, String> {
    let mut client = client.lock().await;
    let mut cursor = BackupCursor::default();
    // Keep the same client locked from the initial SELECT through the last
    // fetch. Never reopen, offset or replay a failed read on another session.
    let result = async {
        loop {
            if is_canceled(&canceled) {
                return Err(canceled_error());
            }
            let page: BackupPage = if let Some(id) = cursor.session.as_deref() {
                let params = agent_fetch_query_page_params(id, batch_size);
                client.fetch_query_page_with_timeout_and_cancel(params, timeout, canceled.clone()).await?
            } else {
                let params = agent_execute_query_page_params(
                    sql,
                    None,
                    None,
                    QueryExecutionOptions {
                        max_rows: Some(MAX_BACKUP_ROWS),
                        page_size: Some(batch_size),
                        fetch_size: Some(batch_size),
                        timeout_secs: Some(timeout.map_or(0, |t| t.as_secs())),
                        ..Default::default()
                    },
                );
                client.execute_query_page_with_timeout_and_cancel(params, timeout, canceled.clone()).await?
            };
            if let Err(err) = cursor.check_page(&page) {
                if cursor.session.is_none() {
                    cursor.session = page.session_id;
                }
                return Err(err);
            }
            if is_canceled(&canceled) {
                return Err(canceled_error());
            }
            if !page.rows.is_empty() {
                on_batch(page.rows)?;
            }
            if !page.has_more {
                return Ok(cursor.total as u64);
            }
        }
    }
    .await;
    if result.is_err() {
        if let Some(id) = cursor.session.as_deref() {
            let _ = client.close_query_session::<Value>(id).await;
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn page() -> BackupPage {
        serde_json::from_value(
            json!({"columns":["id"],"column_types":["INTEGER"],"rows":[[1]],"truncated":false,"has_more":false}),
        )
        .unwrap()
    }

    #[test]
    fn requires_pinned_dameng_sessions_and_only_supported_agents() {
        assert!(snapshot_sql(Some(DatabaseType::Dameng), &json!({"ok":true})).is_err());
        assert!(snapshot_sql(Some(DatabaseType::Dameng), &json!({"ok":true,"manualTransactionPinned":false})).is_err());
        assert!(snapshot_sql(Some(DatabaseType::Dameng), &json!({"ok":true,"manualTransactionPinned":true}))
            .unwrap()
            .contains("SERIALIZABLE"));
        assert!(confirm_transaction(&json!({"ok":false})).is_err());
        assert!(snapshot_sql(Some(DatabaseType::Kingbase), &Value::Null).is_err());
        assert!(snapshot_sql(Some(DatabaseType::Kingbase), &json!({"ok":true})).unwrap().contains("READ ONLY"));
        assert!(snapshot_sql(Some(DatabaseType::Oracle), &json!({"ok":true})).is_err());
    }

    #[test]
    fn incomplete_backup_pages_are_not_successful_end_of_data() {
        let valid = json!({"columns":["id"],"column_types":["integer"],"rows":[],"truncated":false,"has_more":false});
        for key in ["rows", "truncated", "has_more"] {
            let mut missing = valid.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<BackupPage>(missing).is_err());
        }
        let mut result = page();
        result.session_id = Some("still-open".to_owned());
        assert!(BackupCursor::default().check_page(&result).is_err());
    }

    #[test]
    fn backup_cursor_validates_stream_boundaries() {
        let mut cursor = BackupCursor::default();
        let mut first = page();
        first.has_more = true;
        assert!(cursor.check_page(&first).is_err());
        first.session_id = Some("cursor".into());
        cursor.check_page(&first).unwrap();
        let mut next = first.clone();
        next.session_id = Some("other".into());
        assert!(cursor.check_page(&next).is_err());
        let mut empty = first.clone();
        empty.rows.clear();
        assert!(cursor.check_page(&empty).is_err());
        empty.has_more = false;
        empty.session_id = None;
        cursor.check_page(&empty).unwrap();
        assert_eq!(cursor.total, 1);
        empty.columns.clear();
        assert!(cursor.check_page(&empty).is_err());
    }

    #[test]
    fn backup_cursor_rejects_binary_types_and_inline_binary_cells() {
        for ty in ["VarBinary(1024)", "LONG RAW", " blob ", "bytea[]", "BINARY VARYING(2)"] {
            assert!(validate_column_type(ty).is_err());
        }
        for ty in ["binary_float", "varchar(20)", "integer", "clob"] {
            validate_column_type(ty).unwrap();
        }
        let mut p = page();
        p.rows[0][0] = json!({"$binary":"AA=="});
        assert!(BackupCursor::default().check_page(&p).is_err());
        p.rows[0][0] = json!("0x00");
        p.column_types[0] = "BLOB".into();
        assert!(BackupCursor::default().check_page(&p).is_err());
    }

    #[test]
    fn backup_cursor_rejects_truncation_and_rows_missing_cells() {
        let mut cursor = BackupCursor::default();
        let mut p = page();
        p.truncated = true;
        assert!(cursor.check_page(&p).is_err());
        p.truncated = false;
        p.rows[0].clear();
        assert!(cursor.check_page(&p).is_err());
        cursor.total = MAX_BACKUP_ROWS - 1;
        assert!(cursor.check_page(&page()).is_err());
    }
}

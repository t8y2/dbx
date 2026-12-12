use std::sync::{Arc, Mutex};

use crate::{
    connection::AppState,
    models::connection::DatabaseType,
    persistence::task_history::{TaskItemStatus, TransferTaskJournal},
};

use super::transfer::{TransferProgress, TransferRequest, TransferStatus};

struct ProgressEmitter<F> {
    callback: Mutex<F>,
    terminal: Mutex<Option<TransferProgress>>,
}

impl<F> ProgressEmitter<F>
where
    F: FnMut(TransferProgress) + Send,
{
    fn new(callback: F) -> Self {
        Self { callback: Mutex::new(callback), terminal: Mutex::new(None) }
    }

    fn emit(&self, progress: TransferProgress) {
        (self.callback.lock().unwrap_or_else(std::sync::PoisonError::into_inner))(progress);
    }

    fn emit_terminal(&self, progress: TransferProgress) {
        *self.terminal.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(progress);
    }

    fn take_terminal(&self, transfer_id: &str, total_tables: usize) -> TransferProgress {
        self.terminal.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take().unwrap_or_else(|| {
            TransferProgress {
                oracle_package_approval: None,
                oracle_package_preflight: None,
                oracle_routine_operation: None,
                transfer_id: transfer_id.to_string(),
                table: String::new(),
                table_index: total_tables,
                total_tables,
                rows_transferred: 0,
                total_rows: None,
                status: TransferStatus::Error,
                error: Some("Transfer ended without a terminal result".to_string()),
                terminal: true,
            }
        })
    }
}

fn emit_progress<F>(emitter: &ProgressEmitter<F>, progress: TransferProgress)
where
    F: FnMut(TransferProgress) + Send,
{
    emitter.emit(progress);
}

async fn emit_terminal_progress<F>(
    emitter: &ProgressEmitter<F>,
    _history: Option<&TransferTaskJournal>,
    progress: TransferProgress,
) where
    F: FnMut(TransferProgress) + Send,
{
    emitter.emit_terminal(progress);
}

fn cancelled_table_counts(
    source: &DatabaseType,
    target: &DatabaseType,
    moved_rows: Option<u64>,
    source_rows: Option<u64>,
) -> (u64, Option<u64>) {
    // Paged writers can already have committed part of the current table.
    if matches!((source, target), (DatabaseType::Mysql, DatabaseType::Mysql))
        || super::transfer::mysql_xugu::is_pair(source, target)
        || super::transfer::oracle_xugu::is_pair(source, target)
    {
        (moved_rows.unwrap_or(0), source_rows)
    } else {
        (0, None)
    }
}

fn preflight_terminal_progress(
    source: &DatabaseType,
    target: &DatabaseType,
    mut progress: TransferProgress,
) -> TransferProgress {
    // Oracle's pair-local source scan can be cancelled before any table work.
    // Do not turn that cancellation into a schema-object failure, or change
    // existing preflight error handling for other transfer pairs.
    if super::transfer::oracle_xugu::is_pair(source, target) && progress.error.as_deref() == Some("Cancelled") {
        progress.status = TransferStatus::Cancelled;
        progress.error = None;
    }
    progress
}

#[allow(clippy::too_many_arguments)]
pub async fn run_transfer<F>(
    state: Arc<AppState>,
    request: TransferRequest,
    source_db_type: DatabaseType,
    target_db_type: DatabaseType,
    source_pool_key: String,
    target_pool_key: String,
    history: Option<TransferTaskJournal>,
    operation_timeout_secs: Option<u64>,
    progress_callback: F,
) -> TransferProgress
where
    F: FnMut(TransferProgress) + Send,
{
    let transfer_id = request.transfer_id.clone();
    let total_tables = request.tables.len();
    let app = ProgressEmitter::new(progress_callback);

    let (routine_context, package_transfer) = match async {
        // Reject interpreted source/target data before preflight I/O or claiming
        // package approvals. Keep the later check after those awaited steps too.
        super::transfer::check_data_charset_transfer(&state, &request).await?;
        super::transfer::validate_transfer_database_pair(&request, &source_db_type, &target_db_type)?;
        if super::transfer::mysql_xugu::is_pair(&source_db_type, &target_db_type) {
            super::transfer::mysql_xugu::preflight(&state, &request, &source_pool_key, &target_pool_key).await?;
        }
        if super::transfer::oracle_xugu::is_pair(&source_db_type, &target_db_type) {
            super::transfer::oracle_xugu::preflight(&state, &request, &source_pool_key, &target_pool_key).await?;
        }
        let routine = crate::schema::oracle_routines::capture_routine_transfer_context(
            &state,
            &request.source_connection_id,
            &request.target_connection_id,
        )
        .await?;
        let mut table_structure =
            if request.oracle_packages.as_ref().is_some_and(|packages| packages.pending_tables.is_some()) {
                Some(
                    super::transfer::build_package_transfer_structure(
                        &state,
                        &request,
                        &source_db_type,
                        &target_db_type,
                        &source_pool_key,
                        &target_pool_key,
                    )
                    .await?,
                )
            } else {
                None
            };
        let packages =
            crate::schema::oracle_routines::claim_transfer_packages(&state, &request, table_structure.as_mut()).await?;
        Ok::<_, crate::schema::oracle_routines::PackageTransferPreflightError>((routine, packages))
    }
    .await
    {
        Ok(context) => context,
        Err(error) => {
            let progress = preflight_terminal_progress(&source_db_type, &target_db_type, error.into_progress(&request));
            if !matches!(progress.status, TransferStatus::Cancelled) {
                if let Some(journal) = history.as_ref() {
                    journal.record_schema_objects_error(false).await;
                }
            }
            super::transfer::clear_cancelled(&transfer_id).await;
            return progress;
        }
    };

    super::transfer::with_transfer_operation_timeout(operation_timeout_secs, async {
        if let Err(error) = super::transfer::check_data_charset_transfer(&state, &request).await {
            emit_terminal_progress(
                &app,
                history.as_ref(),
                TransferProgress {
                    oracle_package_approval: None,
                    oracle_package_preflight: None,
                    oracle_routine_operation: None,
                    transfer_id: transfer_id.clone(),
                    table: String::new(),
                    table_index: 0,
                    total_tables,
                    rows_transferred: 0,
                    total_rows: None,
                    status: TransferStatus::Error,
                    error: Some(error),
                    terminal: true,
                },
            )
            .await;
            return;
        }
        // Sort tables by FK dependency so referenced tables are transferred first,
        // and keep the foreign key metadata fetched along the way — MySQL-family
        // targets reuse it per table below instead of re-querying it.
        // Skip for external Doris/StarRocks catalogs — the database name does not
        // exist in the default catalog and sorting is unnecessary (no FK constraints).
        let native_xugu_pair = source_db_type == DatabaseType::Xugu && target_db_type == DatabaseType::Xugu;
        let (mut sorted_tables, known_foreign_keys) = {
            let skip_fk_sort = {
                let configs = state.configs.read().await;
                configs
                    .get(&request.source_connection_id)
                    .and_then(|config| {
                        super::transfer::resolve_external_transfer_catalog_for_config(
                            request.source_catalog.as_deref(),
                            config,
                        )
                    })
                    .is_some()
            };
            if skip_fk_sort || (native_xugu_pair && !super::transfer::should_copy_data(&request.content)) {
                (request.tables.clone(), std::collections::HashMap::new())
            } else {
                match super::transfer::sort_tables_by_fk_dependency_cancellable(
                    &state,
                    &request.source_connection_id,
                    &request.source_database,
                    &request.source_schema,
                    &request.tables,
                    true,
                    Some(&transfer_id),
                )
                .await
                {
                    Ok(sorted) => sorted,
                    Err(e) if e == "Cancelled" => {
                        emit_terminal_progress(
                            &app,
                            history.as_ref(),
                            TransferProgress {
                                oracle_package_approval: None,
                                oracle_package_preflight: None,
                                oracle_routine_operation: None,
                                transfer_id: transfer_id.clone(),
                                table: String::new(),
                                table_index: 0,
                                total_tables,
                                rows_transferred: 0,
                                total_rows: None,
                                status: TransferStatus::Cancelled,
                                error: None,
                                terminal: true,
                            },
                        )
                        .await;
                        super::transfer::clear_cancelled(&transfer_id).await;
                        return;
                    }
                    Err(e) => {
                        log::warn!("[transfer] failed to sort tables by FK dependency, using original order: {e}");
                        (request.tables.clone(), std::collections::HashMap::new())
                    }
                }
            }
        };

        let total_tables = sorted_tables.len();
        log::info!("[transfer] starting transfer_id={} tables={}", transfer_id, total_tables);

        let mut failed_tables: Vec<String> = Vec::new();
        let mut pending_fk_alters: Vec<(String, String)> = Vec::new();
        let mut last_rows_transferred = 0_u64;
        let mut last_total_rows = None;

        // Xugu sequences precede table creation, so validate every table to be
        // created before preparing any target-side object.
        let (xugu_tables, xugu_object_plan) = if native_xugu_pair {
            let result = async {
                let (order, tables) = super::transfer::prepare_xugu_tables(
                    &state,
                    &request,
                    &sorted_tables,
                    &source_pool_key,
                    &target_pool_key,
                )
                .await
                .map_err(|error| ("table structure", error))?;
                sorted_tables = order;
                let objects =
                    if super::transfer::should_transfer_schema_objects(&source_db_type, &target_db_type, &request) {
                        let plan = super::transfer::xugu_objects::prepare(&state, &request, &source_pool_key)
                            .await
                            .map_err(|error| ("schema objects", error))?;
                        plan.before_tables(&state, &request, &target_pool_key)
                            .await
                            .map_err(|error| ("schema objects", error))?;
                        Some(plan)
                    } else {
                        None
                    };
                Ok::<_, (&str, String)>((tables, objects))
            }
            .await;
            match result {
                Ok(prepared) => prepared,
                Err((stage, error)) => {
                    emit_terminal_progress(
                        &app,
                        history.as_ref(),
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: stage.into(),
                            table_index: 0,
                            total_tables,
                            rows_transferred: 0,
                            total_rows: None,
                            status: if error == "Cancelled" {
                                TransferStatus::Cancelled
                            } else {
                                TransferStatus::Error
                            },
                            error: Some(error),
                            terminal: true,
                        },
                    )
                    .await;
                    super::transfer::clear_cancelled(&transfer_id).await;
                    return;
                }
            }
        } else {
            (std::collections::HashMap::new(), None)
        };

        // When drop_target_before_create is true, perform a rename pre-pass in
        // parents_first=false order (children first) so that foreign keys on the
        // backup tables remain intact. The main create/insert pass then runs in
        // parents_first=true order (parents first).
        // Children-first order used by the rename pre-pass, kept for the post-loop backup
        // cleanup: a backup can still be referenced by another backup, so the drops must
        // follow the same order.
        let mut backup_drop_order: Vec<String> = Vec::new();
        let backup_names = if request.drop_target_before_create {
            // Re-sort tables in children-first order for the rename pre-pass
            let tables_for_rename = match super::transfer::sort_tables_by_fk_dependency_cancellable(
                &state,
                &request.target_connection_id,
                &request.target_database,
                &request.target_schema,
                &sorted_tables,
                false, // parents_first=false: children first
                Some(&transfer_id),
            )
            .await
            {
                Ok((sorted, _)) => sorted,
                Err(e) if e == "Cancelled" => {
                    emit_terminal_progress(
                        &app,
                        history.as_ref(),
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: "rename pre-pass".to_string(),
                            table_index: 0,
                            total_tables,
                            rows_transferred: 0,
                            total_rows: None,
                            status: TransferStatus::Cancelled,
                            error: None,
                            terminal: true,
                        },
                    )
                    .await;
                    super::transfer::clear_cancelled(&transfer_id).await;
                    return;
                }
                Err(e) => {
                    log::warn!("[transfer] failed to sort tables for rename pre-pass, using original order: {e}");
                    sorted_tables.clone()
                }
            };
            backup_drop_order = tables_for_rename.clone();

            match super::transfer::rename_tables_to_backup(
                &state,
                &request,
                &tables_for_rename,
                target_db_type,
                &target_pool_key,
                |progress| {
                    last_rows_transferred = progress.rows_transferred;
                    last_total_rows = progress.total_rows;
                    emit_progress(&app, progress);
                },
            )
            .await
            {
                Ok(names) => Some(names),
                Err(e) if e == "Cancelled" => {
                    emit_terminal_progress(
                        &app,
                        history.as_ref(),
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: "rename pre-pass".to_string(),
                            table_index: 0,
                            total_tables,
                            rows_transferred: last_rows_transferred,
                            total_rows: last_total_rows,
                            status: TransferStatus::Cancelled,
                            error: None,
                            terminal: true,
                        },
                    )
                    .await;
                    super::transfer::clear_cancelled(&transfer_id).await;
                    return;
                }
                Err(e) => {
                    emit_terminal_progress(
                        &app,
                        history.as_ref(),
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: "rename pre-pass".to_string(),
                            table_index: 0,
                            total_tables,
                            rows_transferred: last_rows_transferred,
                            total_rows: last_total_rows,
                            status: TransferStatus::Error,
                            error: Some(e),
                            terminal: true,
                        },
                    )
                    .await;
                    super::transfer::clear_cancelled(&transfer_id).await;
                    return;
                }
            }
        } else {
            None
        };

        if matches!(source_db_type, DatabaseType::Postgres) && matches!(target_db_type, DatabaseType::Postgres) {
            match super::transfer::transfer_postgres_schema_dependencies(
                &state,
                &request,
                &source_pool_key,
                &target_pool_key,
                |progress| {
                    last_rows_transferred = progress.rows_transferred;
                    last_total_rows = progress.total_rows;
                    emit_progress(&app, progress);
                },
            )
            .await
            {
                Ok(()) => {}
                Err(e) if e == "Cancelled" => {
                    emit_terminal_progress(
                        &app,
                        history.as_ref(),
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: "schema dependencies".to_string(),
                            table_index: 0,
                            total_tables,
                            rows_transferred: last_rows_transferred,
                            total_rows: last_total_rows,
                            status: TransferStatus::Cancelled,
                            error: None,
                            terminal: true,
                        },
                    )
                    .await;
                    super::transfer::clear_cancelled(&transfer_id).await;
                    return;
                }
                Err(e) => {
                    emit_terminal_progress(
                        &app,
                        history.as_ref(),
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: "schema dependencies".to_string(),
                            table_index: 0,
                            total_tables,
                            rows_transferred: last_rows_transferred,
                            total_rows: last_total_rows,
                            status: TransferStatus::Error,
                            error: Some(e),
                            terminal: true,
                        },
                    )
                    .await;
                    super::transfer::clear_cancelled(&transfer_id).await;
                    return;
                }
            }
        }
        // Overwrite clears each target right before copying it, parents first, which cannot
        // clear a table another selected table references. Empty those children first now.
        let overwrite_cleared = match super::transfer::clear_overwrite_targets_with_prepared_xugu_tables(
            &state,
            &request,
            &sorted_tables,
            target_db_type,
            &target_pool_key,
            native_xugu_pair.then_some(&xugu_tables),
        )
        .await
        {
            Ok(cleared) => cleared,
            Err(e) => {
                let cancelled = e == "Cancelled";
                emit_terminal_progress(
                    &app,
                    history.as_ref(),
                    TransferProgress {
                        oracle_package_approval: None,
                        oracle_package_preflight: None,
                        oracle_routine_operation: None,
                        transfer_id: transfer_id.clone(),
                        table: "overwrite pre-pass".to_string(),
                        table_index: 0,
                        total_tables,
                        rows_transferred: last_rows_transferred,
                        total_rows: last_total_rows,
                        status: if cancelled { TransferStatus::Cancelled } else { TransferStatus::Error },
                        error: if cancelled { None } else { Some(e) },
                        terminal: true,
                    },
                )
                .await;
                super::transfer::clear_cancelled(&transfer_id).await;
                return;
            }
        };

        for (i, table) in sorted_tables.iter().enumerate() {
            if super::transfer::is_cancelled(&transfer_id).await {
                emit_terminal_progress(
                    &app,
                    history.as_ref(),
                    TransferProgress {
                        oracle_package_approval: None,
                        oracle_package_preflight: None,
                        oracle_routine_operation: None,
                        transfer_id: transfer_id.clone(),
                        table: table.clone(),
                        table_index: i,
                        total_tables,
                        rows_transferred: last_rows_transferred,
                        total_rows: last_total_rows,
                        status: TransferStatus::Cancelled,
                        error: None,
                        terminal: true,
                    },
                )
                .await;
                super::transfer::clear_cancelled(&transfer_id).await;
                return;
            }

            log::info!("[transfer] table {}/{}: {}", i + 1, total_tables, table);
            let history_item_index =
                history.as_ref().and_then(|journal| journal.item_index_for_table(table)).unwrap_or(i);
            if let Some(journal) = history.as_ref() {
                journal.start_table(history_item_index).await;
            }
            let mut source_row_count = None;
            let mut moved_row_count = None;
            let history_for_progress = history.as_ref();
            let history_for_count = history.as_ref();
            let result = super::transfer::transfer_table_with_prepared_xugu_table(
                &state,
                &request,
                table,
                i,
                &source_db_type,
                &target_db_type,
                &source_pool_key,
                &target_pool_key,
                &known_foreign_keys,
                &mut pending_fk_alters,
                backup_names.as_ref(),
                overwrite_cleared.contains(table),
                xugu_tables.get(table).cloned(),
                |progress| {
                    last_rows_transferred = progress.rows_transferred;
                    last_total_rows = progress.total_rows;
                    moved_row_count = Some(progress.rows_transferred);
                    if let Some(journal) = history_for_progress {
                        journal.observe_table_progress(history_item_index, progress.rows_transferred);
                    }
                    emit_progress(&app, progress);
                },
                |source_count| {
                    source_row_count = source_count;
                    if let Some(journal) = history_for_count {
                        journal.observe_source_count(history_item_index, source_count);
                    }
                },
            )
            .await;
            match result {
                Ok(result) => {
                    if let Some(journal) = history.as_ref() {
                        journal
                            .finish_table(
                                history_item_index,
                                TaskItemStatus::Succeeded,
                                result.source_row_count,
                                Some(result.moved_rows),
                            )
                            .await;
                    }
                    emit_progress(
                        &app,
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: table.clone(),
                            table_index: i,
                            total_tables,
                            rows_transferred: result.moved_rows,
                            total_rows: last_total_rows.or(Some(result.moved_rows)),
                            status: TransferStatus::TableDone,
                            error: None,
                            terminal: false,
                        },
                    );
                }
                Err(e) => {
                    if e == "Cancelled" {
                        let (rows_transferred, total_rows) =
                            cancelled_table_counts(&source_db_type, &target_db_type, moved_row_count, source_row_count);
                        if let Some(journal) = history.as_ref() {
                            journal
                                .finish_table(
                                    history_item_index,
                                    TaskItemStatus::Cancelled,
                                    source_row_count,
                                    moved_row_count,
                                )
                                .await;
                        }
                        emit_terminal_progress(
                            &app,
                            history.as_ref(),
                            TransferProgress {
                                oracle_package_approval: None,
                                oracle_package_preflight: None,
                                oracle_routine_operation: None,
                                transfer_id: transfer_id.clone(),
                                table: table.clone(),
                                table_index: i,
                                total_tables,
                                rows_transferred,
                                total_rows,
                                status: TransferStatus::Cancelled,
                                error: None,
                                terminal: true,
                            },
                        )
                        .await;
                        super::transfer::clear_cancelled(&transfer_id).await;
                        return;
                    }
                    if let Some(journal) = history.as_ref() {
                        journal
                            .finish_table(history_item_index, TaskItemStatus::Failed, source_row_count, moved_row_count)
                            .await;
                    }
                    failed_tables.push(table.clone());
                    emit_progress(
                        &app,
                        TransferProgress {
                            oracle_package_approval: None,
                            oracle_package_preflight: None,
                            oracle_routine_operation: None,
                            transfer_id: transfer_id.clone(),
                            table: table.clone(),
                            table_index: i,
                            total_tables,
                            rows_transferred: last_rows_transferred,
                            total_rows: last_total_rows,
                            status: TransferStatus::Error,
                            error: Some(e),
                            terminal: false,
                        },
                    );
                }
            }
        }

        // Add any foreign keys deferred during MySQL-family table creation now that
        // every selected table exists — see transfer_table's use of
        // strip_inline_foreign_key_constraint_lines for why these can't be created
        // inline (a foreign key cycle has no valid CREATE TABLE order at all). The
        // rename pre-pass already freed the backup constraint names, so these re-create
        // the original names without colliding.
        let mut failed_fk_tables: Vec<String> = Vec::new();
        let mut failed_fk_count = 0usize;
        for (table, alter_sql) in &pending_fk_alters {
            if let Err(e) = super::transfer::execute_on_pool(&state, &target_pool_key, alter_sql).await {
                log::warn!("[transfer] failed to add deferred foreign key constraint for {table}: {e}");
                failed_fk_count += 1;
                failed_fk_tables.push(table.clone());
            }
        }
        if failed_fk_count > 0 {
            failed_fk_tables.sort();
            failed_fk_tables.dedup();
            failed_tables.push(format!("{} foreign key(s) on: {}", failed_fk_count, failed_fk_tables.join(", ")));
        }

        // Transfer selected non-table objects (views, procedures, functions,
        // triggers, sequences, events) after the per-table loop. The shared
        // Core decision handles all content modes: DataOnly never
        // transfers schema objects; PG→PG keeps the legacy empty-selection
        // default only when structure participates in the transfer.
        let mut object_outcome = super::transfer::TransferObjectOutcome::default();
        let object_result = if let Some(plan) = xugu_object_plan.as_ref() {
            plan.after_tables(&state, &request, &target_pool_key, &failed_tables, |mut progress| {
                // Object completion is not a copied row. Preserve the table-data
                // counters while reporting the current Xugu schema object.
                progress.rows_transferred = last_rows_transferred;
                progress.total_rows = last_total_rows;
                emit_progress(&app, progress)
            })
            .await
        } else {
            super::transfer::transfer_schema_objects_with_routine_context(
                &state,
                &request,
                &source_pool_key,
                &target_pool_key,
                routine_context.as_ref(),
                |progress| emit_progress(&app, progress),
            )
            .await
        };
        match object_result {
            Ok(outcome) => {
                if let Some(journal) = history.as_ref() {
                    journal.record_object_outcome(&outcome).await;
                }
                object_outcome = outcome;
            }
            Err(e) if e == "Cancelled" => {
                if let Some(journal) = history.as_ref() {
                    journal.record_schema_objects_error(true).await;
                }
                emit_terminal_progress(
                    &app,
                    history.as_ref(),
                    TransferProgress {
                        oracle_package_approval: None,
                        oracle_package_preflight: None,
                        oracle_routine_operation: None,
                        transfer_id: transfer_id.clone(),
                        table: "schema objects".to_string(),
                        table_index: total_tables,
                        total_tables,
                        rows_transferred: 0,
                        total_rows: None,
                        status: TransferStatus::Cancelled,
                        error: None,
                        terminal: true,
                    },
                )
                .await;
                super::transfer::clear_cancelled(&transfer_id).await;
                return;
            }
            Err(e) => {
                if let Some(journal) = history.as_ref() {
                    journal.record_schema_objects_error(false).await;
                }
                failed_tables.push("schema objects".to_string());
                emit_progress(
                    &app,
                    TransferProgress {
                        oracle_package_approval: None,
                        oracle_package_preflight: None,
                        oracle_routine_operation: None,
                        transfer_id: transfer_id.clone(),
                        table: "schema objects".to_string(),
                        table_index: total_tables,
                        total_tables,
                        rows_transferred: 0,
                        total_rows: None,
                        status: TransferStatus::Error,
                        error: Some(e),
                        terminal: false,
                    },
                );
            }
        }
        if !object_outcome.failed.is_empty() {
            failed_tables.push(format!("schema objects ({})", object_outcome.failed.len()));
        }

        if let Some(packages) = &package_transfer {
            // A failed prerequisite leaves its actual table/object results intact;
            // no package step is sent, and unsent steps are not counted as writes.
            let (outcome, package_cancelled, preflight_error) = packages
                .run(&state, &request, failed_tables.is_empty(), |progress| emit_progress(&app, progress))
                .await;
            if let Some(error) = preflight_error {
                failed_tables.push(format!("package preflight: {error}"));
            }
            if !outcome.failed.is_empty() {
                failed_tables.push("package objects".into());
            }
            if let Some(journal) = history.as_ref() {
                journal.record_object_outcome(&outcome).await;
            }
            object_outcome.transferred.extend(outcome.transferred);
            object_outcome.skipped.extend(outcome.skipped);
            object_outcome.failed.extend(outcome.failed);
            if package_cancelled {
                if let Some(journal) = history.as_ref() {
                    journal.record_schema_objects_error(true).await;
                }
                emit_terminal_progress(
                    &app,
                    history.as_ref(),
                    TransferProgress {
                        oracle_package_approval: None,
                        oracle_package_preflight: None,
                        oracle_routine_operation: None,
                        transfer_id: transfer_id.clone(),
                        table: "package objects".into(),
                        table_index: total_tables,
                        total_tables,
                        rows_transferred: last_rows_transferred,
                        total_rows: last_total_rows,
                        status: TransferStatus::Cancelled,
                        error: None,
                        terminal: true,
                    },
                )
                .await;
                super::transfer::clear_cancelled(&transfer_id).await;
                return;
            }
        }

        // The rename pre-pass left one backup per rebuilt table. Drop them only now that
        // every table, every deferred foreign key and every selected schema object has
        // succeeded — a failure anywhere above keeps the originals recoverable under
        // their backup names.
        if let Some(backup_names) = backup_names.as_ref() {
            if failed_tables.is_empty() {
                if let Err(e) = super::transfer::drop_backup_tables(
                    &state,
                    &request,
                    target_db_type,
                    &target_pool_key,
                    backup_names,
                    &backup_drop_order,
                )
                .await
                {
                    failed_tables.push(e);
                }
            } else {
                log::warn!(
                    "[transfer] keeping {} backup table(s) because {} step(s) failed",
                    backup_names.len(),
                    failed_tables.len()
                );
            }
        }
        let skip_suffix = if !object_outcome.skipped.is_empty() && failed_tables.is_empty() {
            format!("，跳过 {} 个已存在对象", object_outcome.skipped.len())
        } else if !object_outcome.skipped.is_empty() {
            format!("；跳过 {} 个已存在对象", object_outcome.skipped.len())
        } else {
            String::new()
        };

        emit_terminal_progress(
            &app,
            history.as_ref(),
            TransferProgress {
                oracle_package_approval: None,
                oracle_package_preflight: None,
                oracle_routine_operation: None,
                transfer_id: transfer_id.clone(),
                table: String::new(),
                table_index: total_tables,
                total_tables,
                rows_transferred: last_rows_transferred,
                total_rows: last_total_rows,
                status: if failed_tables.is_empty() { TransferStatus::Done } else { TransferStatus::Error },
                error: if failed_tables.is_empty() {
                    if skip_suffix.is_empty() {
                        None
                    } else {
                        Some(skip_suffix.clone())
                    }
                } else {
                    Some(format!(
                        "{} table(s) failed: {}{}",
                        failed_tables.len(),
                        failed_tables.iter().take(5).cloned().collect::<Vec<_>>().join(", "),
                        skip_suffix
                    ))
                },
                terminal: true,
            },
        )
        .await;
        super::transfer::clear_cancelled(&transfer_id).await;
    })
    .await;

    super::transfer::clear_cancelled(&transfer_id).await;
    app.take_terminal(&transfer_id, total_tables)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::connection::ConnectionConfig;
    use serde_json::json;

    #[test]
    fn oracle_xugu_preflight_cancellation_is_not_a_schema_error() {
        let progress = |message: &str| TransferProgress {
            oracle_package_approval: None,
            oracle_package_preflight: None,
            oracle_routine_operation: None,
            transfer_id: "cancel-preflight".into(),
            table: "schema objects".into(),
            table_index: 0,
            total_tables: 1,
            rows_transferred: 0,
            total_rows: None,
            status: TransferStatus::Error,
            error: Some(message.into()),
            terminal: true,
        };
        let cancelled = preflight_terminal_progress(&DatabaseType::Oracle, &DatabaseType::Xugu, progress("Cancelled"));
        assert!(matches!(cancelled.status, TransferStatus::Cancelled));
        assert!(cancelled.error.is_none());
        assert_eq!(cancelled.rows_transferred, 0);
        assert!(cancelled.terminal);
        let failed =
            preflight_terminal_progress(&DatabaseType::Oracle, &DatabaseType::Xugu, progress("permission denied"));
        assert!(matches!(failed.status, TransferStatus::Error));
        assert_eq!(failed.error.as_deref(), Some("permission denied"));
        for (source, target) in [
            (DatabaseType::Mysql, DatabaseType::Xugu),
            (DatabaseType::Xugu, DatabaseType::Xugu),
            (DatabaseType::Oracle, DatabaseType::Postgres),
        ] {
            let unchanged = preflight_terminal_progress(&source, &target, progress("Cancelled"));
            assert!(matches!(unchanged.status, TransferStatus::Error));
            assert_eq!(unchanged.error.as_deref(), Some("Cancelled"));
        }
    }

    #[test]
    fn transfer_cancellation_preserves_only_current_table_acknowledged_rows() {
        assert_eq!(
            cancelled_table_counts(&DatabaseType::Oracle, &DatabaseType::Xugu, Some(413), Some(10_000)),
            (413, Some(10_000))
        );
        assert_eq!(
            cancelled_table_counts(&DatabaseType::Mysql, &DatabaseType::Xugu, Some(413), Some(10_000)),
            (413, Some(10_000))
        );
        assert_eq!(
            cancelled_table_counts(&DatabaseType::Mysql, &DatabaseType::Xugu, None, Some(10_000)),
            (0, Some(10_000))
        );
        assert_eq!(cancelled_table_counts(&DatabaseType::Mysql, &DatabaseType::Xugu, None, None), (0, None));
        assert_eq!(
            cancelled_table_counts(&DatabaseType::Mysql, &DatabaseType::Mysql, Some(1_000), Some(160_000)),
            (1_000, Some(160_000))
        );
        for (source, target) in [(DatabaseType::Xugu, DatabaseType::Xugu), (DatabaseType::Postgres, DatabaseType::Xugu)]
        {
            assert_eq!(cancelled_table_counts(&source, &target, Some(413), Some(10_000)), (0, None));
        }
    }

    #[tokio::test]
    async fn data_charset_transfer_stops_before_preflight_or_connection_capture() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "legacy", "name": "legacy", "db_type": "mysql", "host": "127.0.0.1",
            "port": 1, "username": "", "password": "", "url_params": "dataCharset=GBK"
        }))
        .unwrap();
        state.configs.write().await.insert("legacy".into(), config);
        for (source, target, source_type, target_type) in [
            ("legacy", "unconfigured", DatabaseType::Mysql, DatabaseType::Xugu),
            ("unconfigured", "legacy", DatabaseType::Mysql, DatabaseType::Mysql),
        ] {
            let request: TransferRequest = serde_json::from_value(json!({
                "transferId": uuid::Uuid::new_v4().to_string(), "sourceConnectionId": source,
                "sourceDatabase": "db", "sourceSchema": "db", "targetConnectionId": target,
                "targetDatabase": "db", "targetSchema": "db", "tables": ["must-not-read"],
                "createTable": false, "content": "dataOnly", "batchSize": 100
            }))
            .unwrap();
            let terminal = run_transfer(
                state.clone(),
                request,
                source_type,
                target_type,
                "no-source-pool".into(),
                "no-target-pool".into(),
                None,
                None,
                |_| panic!("compatibility rejection must precede progress"),
            )
            .await;
            assert!(terminal.terminal);
            assert!(matches!(terminal.status, TransferStatus::Error));
            assert!(terminal.error.unwrap().starts_with(crate::query::mysql_data_charset_policy::TRANSFER_UNSUPPORTED));
            assert!(terminal.oracle_package_approval.is_none());
            assert!(terminal.oracle_package_preflight.is_none());
            assert!(terminal.oracle_routine_operation.is_none());
        }
        assert!(state.connection_pools_snapshot().await.is_empty());
    }

    #[tokio::test]
    async fn unsupported_package_requests_stop_before_connection_capture_or_any_table_work() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));
        for content in ["structureOnly", "structureAndData", "dataOnly"] {
            let request: TransferRequest = serde_json::from_value(json!({
                "transferId": uuid::Uuid::new_v4().to_string(), "sourceConnectionId": "unconfigured-source",
                "sourceDatabase": "tenant", "sourceSchema": "SOURCE", "targetConnectionId": "unconfigured-target",
                "targetDatabase": "tenant", "targetSchema": "TARGET", "tables": ["must-not-write"],
                "createTable": true, "content": content,
                "objects": [{"objectType":"PACKAGE_BODY", "names":["Pkg.With.Dot😀"]}], "batchSize": 100,
            }))
            .unwrap();
            let terminal = run_transfer(
                state.clone(),
                request,
                DatabaseType::Dameng,
                DatabaseType::Oracle,
                "not-a-source-pool".into(),
                "not-a-target-pool".into(),
                None,
                None,
                |_| panic!("Unsupported package request must stop before progress or writes"),
            )
            .await;
            assert!(terminal.terminal);
            assert!(matches!(terminal.status, TransferStatus::Error));
            assert!(terminal.error.unwrap().contains("actual Oracle or OceanBase Oracle"));
        }
    }

    #[tokio::test]
    async fn empty_data_only_transfer_completes_without_schema_object_progress() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));

        for id in ["source", "target"] {
            let path = directory.path().join(format!("{id}.db"));
            crate::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
            let config: ConnectionConfig = serde_json::from_value(json!({
                "id": id,
                "name": id,
                "db_type": "sqlite",
                "host": path.to_str().unwrap(),
                "port": 0,
                "username": "",
                "password": "",
                "database": null,
                "one_time": false,
                "save_password": false,
                "read_only": false
            }))
            .unwrap();
            state.configs.write().await.insert(id.to_string(), config);
        }

        let source_pool = super::super::transfer::ensure_transfer_pool(&state, "source", "main", None).await.unwrap();
        let target_pool = super::super::transfer::ensure_transfer_pool(&state, "target", "main", None).await.unwrap();
        let request: TransferRequest = serde_json::from_value(json!({
            "transferId": uuid::Uuid::new_v4().to_string(),
            "sourceConnectionId": "source",
            "sourceDatabase": "main",
            "sourceSchema": "main",
            "targetConnectionId": "target",
            "targetDatabase": "main",
            "targetSchema": "main",
            "tables": [],
            "createTable": false,
            "dropTargetBeforeCreate": false,
            "dropTargetConfirmed": false,
            "content": "dataOnly",
            "objects": [],
            "mode": "append",
            "batchSize": 1000
        }))
        .unwrap();
        let transfer_id = request.transfer_id.clone();
        let observed = Arc::new(Mutex::new(Vec::new()));
        let observed_for_callback = observed.clone();

        let terminal = run_transfer(
            state,
            request,
            DatabaseType::Sqlite,
            DatabaseType::Sqlite,
            source_pool,
            target_pool,
            None,
            None,
            move |progress| {
                observed_for_callback.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(progress);
            },
        )
        .await;

        assert!(matches!(terminal.status, TransferStatus::Done));
        assert!(terminal.terminal);
        assert!(terminal.error.is_none());
        assert!(
            observed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .all(|progress| progress.table != "schema objects"),
            "data-only no-op must not emit schema-object progress"
        );
        assert!(!super::super::transfer::is_cancelled(&transfer_id).await);
    }

    #[tokio::test]
    async fn xugu_runner_checks_every_new_table_before_writing_and_preserves_data_only_rename() {
        use serde_json::Value;

        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("agent.py");
        std::fs::write(
            &script,
            r#"import json, pathlib, sys, time
scenario, log_directory = sys.argv[1:]
log_directory = pathlib.Path(log_directory)
sequence_marker = log_directory / 'sequence-created'
parent_marker = log_directory / 'parent-populated'
sessions = {}
first_target_probes = 0
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    method, params = req['method'], req.get('params', {})
    session = params.get('agentSessionId')
    if method == 'open_session':
        sessions[session] = params['username']
    role = sessions.get(session)
    if role:
        with (log_directory / (role + '.jsonl')).open('a', encoding='utf-8') as log:
            log.write(json.dumps(req) + '\n')
    reply = {'jsonrpc': '2.0', 'id': req['id']}
    result = []
    if method == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
    elif method in ('open_session', 'validate_session', 'close_session', 'shutdown'):
        result = {'ok': True}
    elif method == 'list_tables' and role == 'target':
        if scenario in ('data', 'data view'):
            result = [{'name': 'Archive', 'table_type': 'TABLE' if scenario == 'data' else 'VIEW', 'schema': 'Dst'}]
        if scenario == 'data owned view':
            result = [{'name': 'Archive', 'table_type': 'VIEW', 'schema': 'Dst'}]
        if scenario in ('structure view', 'different schema'):
            result = [{'name': 'First', 'table_type': 'VIEW' if scenario == 'structure view' else 'TABLE', 'schema': 'DST'}]
    elif method == 'get_columns':
        result = [{'name': 'ID', 'data_type': 'INTEGER', 'is_nullable': False, 'is_primary_key': False}]
    elif method == 'list_foreign_keys' and role == 'target' and scenario == 'concurrent create' and params['table'] == 'Second':
        result = [{'name': 'FK', 'column': 'ID', 'ref_schema': 'Dst', 'ref_table': 'First', 'ref_column': 'ID'}]
    elif method == 'list_foreign_keys' and role == 'source' and scenario == 'data cross schema':
        ref_schema, ref_table = ('Other', 'Second') if params['table'] == 'First' else ('Src', 'First')
        result = [{'name': 'FK', 'column': 'ID', 'ref_schema': ref_schema, 'ref_table': ref_table, 'ref_column': 'ID'}]
    elif method == 'list_objects' and 'SEQUENCE' in params.get('object_types', []):
        if role == 'source' or sequence_marker.exists():
            result = [{'name': 'S', 'object_type': 'SEQUENCE', 'schema': 'Src' if role == 'source' else 'Dst', 'valid': True}]
    elif method == 'get_object_source':
        name, kind = params['name'], params['object_type']
        targets = []
        if kind == 'SEQUENCE':
            ddl = 'CREATE SEQUENCE "Src"."S" START WITH 1;'
        else:
            ddl = 'CREATE TABLE "Src"."%s" ("ID" INTEGER);' % name
            if (scenario == 'complete' or scenario.startswith('external parent ')) and name == 'First':
                ddl = 'CREATE TABLE "Src"."First" ("ID" INTEGER, "A" INTEGER, "SPAN" INTERVAL DAY(2) TO SECOND(3));'
                ddl += ' ALTER TABLE "Src"."First" ADD CONSTRAINT "FK" FOREIGN KEY ("ID", "A") REFERENCES "pre""Src"."P" ("ID", "ref""key,one");'
                targets = [{'schema': 'pre"Src', 'table': 'P', 'columns': ['ID', 'ref"key,one']}]
            if scenario == 'index collision':
                ddl += ' CREATE INDEX "IDX" ON "Src"."First" ("ID");'
            if scenario in ('constraint collision', 'self reference', 'external reference aliases new table'):
                ref_schema = 'Dst' if scenario == 'external reference aliases new table' else 'Src'
                id_key = '' if ref_schema == 'Dst' else ' PRIMARY KEY'
                ddl = 'CREATE TABLE "Src"."First" ("ID" INTEGER%s, "PARENT_ID" INTEGER);' % id_key
                ddl += ' ALTER TABLE "Src"."First" ADD CONSTRAINT "FK" FOREIGN KEY ("PARENT_ID") REFERENCES "%s"."First" ("ID");' % ref_schema
                targets = [{'schema': ref_schema, 'table': 'First', 'columns': ['ID']}]
            if scenario == 'cyclic foreign keys' or (scenario in ('mixed case dependency', 'existing parent data', 'external existing parent data', 'selected parent wrong key') and name == 'First'):
                parent = 'Second' if name == 'First' else 'First'
                ref_schema = 'Dst' if scenario == 'external existing parent data' else 'Src'
                ddl += ' ALTER TABLE "Src"."%s" ADD CONSTRAINT "FK_%s" FOREIGN KEY ("ID") REFERENCES "%s"."%s" ("ID");' % (name, name, ref_schema, parent)
                targets = [{'schema': ref_schema, 'table': parent, 'columns': ['ID']}]
            if scenario == 'missing external foreign key target':
                ddl += ' ALTER TABLE "Src"."First" ADD CONSTRAINT "FK" FOREIGN KEY ("ID") REFERENCES "Other"."Missing" ("ID");'
                targets = [{'schema': 'Other', 'table': 'Missing', 'columns': ['ID']}]
            if scenario == 'missing referenced columns' and name == 'First':
                targets = [{'schema': 'Src', 'table': 'First'}]
            if scenario == 'create collision':
                ddl = 'CREATE TABLE "Src"."First" ("ID" INTEGER, CONSTRAINT "PK" PRIMARY KEY ("ID"));'
            if scenario.endswith(' collision'):
                ddl += ' COMMENT ON TABLE "Src"."First" IS \'after failure\';'
        result = {'name': name, 'schema': 'Src', 'object_type': kind, 'source': ddl, 'foreign_key_targets': targets}
        if scenario == 'missing dependency evidence':
            del result['foreign_key_targets']
        if name == 'Second' and scenario == 'denied':
            reply['error'] = {'code': -1, 'message': 'permission denied'}
        if name == 'First' and scenario in ('structure view', 'different schema'):
            reply['error'] = {'code': -1, 'message': 'permission denied'}
        if name == 'Second' and scenario == 'legacy':
            reply['error'] = {'code': -1, 'message': 'object source is not supported for TABLE'}
        if name == 'Second' and scenario == 'unavailable':
            result['source'] = ''
        if name == 'Second' and scenario == 'different identity':
            result['name'] = 'SECOND'
        if name == 'Second' and scenario == 'cancelled':
            time.sleep(0.3)
    elif method in ['execute_query', 'start_table_read']:
        sql = params.get('sql', '')
        if role == 'target' and sql.startswith('CREATE SEQUENCE'):
            sequence_marker.touch()
        if role == 'target' and scenario == 'index collision' and sql.startswith('CREATE INDEX'):
            reply['error'] = {'code': -1, 'message': 'index IDX already exists'}
        if role == 'target' and scenario == 'constraint collision' and sql.startswith('ALTER TABLE'):
            reply['error'] = {'code': -1, 'message': 'constraint FK already exists'}
        if role == 'target' and scenario == 'external reference aliases new table' and sql.startswith('ALTER TABLE'):
            reply['error'] = {'code': -1, 'message': 'no matching primary or unique key on Dst.First'}
        if role == 'target' and scenario == 'external existing parent data':
            if sql.startswith('INSERT INTO "Dst"."Second"'):
                parent_marker.touch()
            if sql.startswith('INSERT INTO "Dst"."First"') and not parent_marker.exists():
                reply['error'] = {'code': -1, 'message': 'referenced Dst.Second row does not exist'}
        if role == 'target' and scenario == 'create collision' and sql.startswith('CREATE TABLE'):
            reply['error'] = {'code': -1, 'message': 'constraint PK already exists'}
        if role == 'target' and scenario == 'concurrent create' and sql.startswith('CREATE TABLE "Dst"."First"'):
            reply['error'] = {'code': -1, 'message': 'table First already exists'}
        rows = []
        if sql.startswith('SELECT s.SCHEMA_NAME, t.TABLE_NAME, c.DEFINE') and role == 'target':
            if "c.CONS_TYPE IN ('P', 'U') AND c.VALID = TRUE AND (c.ENABLE = TRUE OR c.ENABLE IS NULL)" not in sql:
                raise ValueError(sql)
            if "s.SCHEMA_NAME = 'pre\"Src'" in sql and "t.TABLE_NAME = 'P'" in sql:
                if scenario == 'complete':
                    rows = [['pre"Src', 'P', '"ID", "ref""key,one"']]
                elif scenario == 'external parent wrong key order':
                    rows = [['pre"Src', 'P', '"ref""key,one","ID"'], ['PRE"Src', 'P', '"ID","ref""key,one"']]
                elif scenario == 'external parent missing column':
                    rows = [['pre"Src', 'P', '"ID"']]
                elif scenario == 'external parent permission denied':
                    reply['error'] = {'code': -1, 'message': 'permission denied for ALL_CONSTRAINTS'}
            elif "s.SCHEMA_NAME = 'Dst'" in sql and "t.TABLE_NAME = 'Second'" in sql:
                if scenario in ('existing parent data', 'external existing parent data'):
                    rows = [['Dst', 'Second', '"ID"']]
                elif scenario == 'selected parent wrong key':
                    rows = [['Dst', 'Second', '"Other"']]
        elif sql.startswith('SELECT s.SCHEMA_NAME, t.TABLE_NAME') and role == 'target':
            if scenario.startswith('data owned') and 'FROM ALL_TABLES' in sql:
                reply['error'] = {'code': -1, 'message': 'permission denied for ALL_TABLES'}
            if scenario.startswith('data owned') and 'FROM USER_TABLES' in sql and "t.TABLE_NAME = 'Archive'" in sql:
                if scenario != 'data owned view':
                    rows = [['Dst', 'Archive', 'db', 'Dst']]
                    if scenario == 'data owned wrong schema':
                        rows[0][0] = 'Other'
                    if scenario == 'data owned wrong database':
                        rows[0][2] = 'other_db'
            if scenario == 'data' and "t.TABLE_NAME = 'Archive'" in sql:
                rows = [['Dst', 'Archive']]
            if (scenario == 'complete' or scenario.startswith('external parent ')) and "s.SCHEMA_NAME = 'pre\"Src'" in sql and "t.TABLE_NAME = 'P'" in sql:
                rows = [['pre"Src', 'P']]
            if scenario == 'different schema':
                rows = [['DST', 'First']]
            if scenario in ('existing parent data', 'external existing parent data', 'selected parent wrong key') and "t.TABLE_NAME = 'Second'" in sql:
                rows = [['Dst', 'Second']]
            if scenario == 'data cross schema':
                rows = [['Dst', table] for table in ('First', 'Second') if "t.TABLE_NAME = '%s'" % table in sql]
            if scenario == 'concurrent create':
                if "t.TABLE_NAME = 'First'" in sql:
                    first_target_probes += 1
                    if first_target_probes > 1:
                        rows = [['Dst', 'First']]
                elif "t.TABLE_NAME = 'Second'" in sql:
                    rows = [['Dst', 'Second']]
        elif sql.startswith('SELECT q.IS_SYS'):
            rows = [[False]]
        elif sql.startswith('SELECT COUNT('):
            rows = [[1]]
        elif method == 'start_table_read':
            rows = [[7]]
        result = {'rows': rows, 'columns': ['ID'] if method == 'start_table_read' else [],
                  'affected_rows': 1 if sql.startswith('INSERT') else 0, 'execution_time_ms': 0}
    elif method == 'get_table_ddl':
        result = 'CREATE TABLE "Src"."%s" ("ID" INTEGER);' % params['table']
    if 'error' not in reply:
        reply['result'] = result
    print(json.dumps(reply), flush=True)
    if method == 'shutdown':
        break
"#,
        )
        .unwrap();

        for scenario in [
            "denied",
            "unavailable",
            "legacy",
            "different identity",
            "cancelled",
            "complete",
            "mixed case dependency",
            "existing parent data",
            "external existing parent data",
            "selected parent wrong key",
            "external parent wrong key order",
            "external parent missing column",
            "external parent permission denied",
            "cyclic foreign keys",
            "missing external foreign key target",
            "external reference aliases new table",
            "self reference",
            "missing dependency evidence",
            "missing referenced columns",
            "concurrent create",
            "create collision",
            "index collision",
            "constraint collision",
            "structure view",
            "different schema",
            "data",
            "data cross schema",
            "data view",
            "data owned",
            "data owned wrong schema",
            "data owned wrong database",
            "data owned view",
        ] {
            let run_directory = tempfile::tempdir_in(directory.path()).unwrap();
            let storage =
                crate::persistence::test_storage::open(&run_directory.path().join("storage.db")).await.unwrap();
            let state = Arc::new(AppState::new_with_plugin_and_agent_dir_and_app_version(
                storage,
                run_directory.path().join("plugins"),
                run_directory.path().join("agents"),
                "test",
            ));
            // Object metadata opens ephemeral Agent sessions in addition to the two transfer sessions.
            let launch = state.agent_manager.driver_launch_config_path("xugu");
            std::fs::create_dir_all(launch.parent().unwrap()).unwrap();
            let launch_config = json!({
                "command": if cfg!(windows) { "python" } else { "python3" },
                "args": [script.as_os_str().to_string_lossy().as_ref(), scenario, run_directory.path().to_string_lossy().as_ref()],
            });
            std::fs::write(launch, launch_config.to_string()).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target_database =
                if matches!(scenario, "external reference aliases new table" | "external existing parent data") {
                    "other_db"
                } else {
                    "db"
                };
            for role in ["source", "target"] {
                let config = serde_json::from_value(json!({
                    "id": role, "name": role, "db_type": "xugu", "host": "127.0.0.1",
                    "port": listener.local_addr().unwrap().port(), "username": role, "password": "",
                    "database": if role == "target" { target_database } else { "db" },
                    "connect_timeout_secs": 2, "query_timeout_secs": 1,
                    "keepalive_interval_secs": 0, "idle_timeout_secs": 0,
                }))
                .unwrap();
                state.configs.write().await.insert(role.into(), config);
            }
            let source_pool = state.get_or_create_pool("source", Some("db")).await.unwrap();
            let target_pool = state.get_or_create_pool("target", Some(target_database)).await.unwrap();
            let data_only = scenario.starts_with("data");
            let data_cross_schema = scenario == "data cross schema";
            let ddl_collision = scenario.ends_with(" collision");
            let untrusted_target = matches!(scenario, "structure view" | "different schema");
            let missing_dependency = match scenario {
                "missing external foreign key target" => Some("missing target table 'Other.Missing'"),
                "external reference aliases new table" => Some("missing target table 'Dst.First'"),
                _ => None,
            };
            let self_reference = scenario == "self reference";
            let missing_evidence = scenario == "missing dependency evidence";
            let missing_referenced_columns = scenario == "missing referenced columns";
            let unverified_parent_key = match scenario {
                "selected parent wrong key" => {
                    Some("target table 'Dst.Second' without a matching primary or unique key")
                }
                "external parent wrong key order" | "external parent missing column" => {
                    Some("target table 'pre\"Src.P' without a matching primary or unique key")
                }
                "external parent permission denied" => Some("permission denied for ALL_CONSTRAINTS"),
                _ => None,
            };
            let cycle = scenario == "cyclic foreign keys";
            let mixed_case_dependency = scenario == "mixed case dependency";
            let existing_parent_data = matches!(scenario, "existing parent data" | "external existing parent data");
            let renamed_data_only = data_only && !data_cross_schema;
            let single_table = renamed_data_only
                || ddl_collision
                || untrusted_target
                || missing_dependency.is_some()
                || missing_evidence
                || missing_referenced_columns
                || self_reference;
            let concurrent_create = scenario == "concurrent create";
            let request: TransferRequest = serde_json::from_value(json!({
                "transferId": uuid::Uuid::new_v4().to_string(),
                "sourceConnectionId": "source", "sourceDatabase": "db", "sourceSchema": "Src",
                "targetConnectionId": "target", "targetDatabase": target_database, "targetSchema": "Dst",
                "tables": if single_table { vec!["First"] } else if data_cross_schema { vec!["Second", "First"] } else { vec!["First", "Second"] },
                "targetTableNames": if renamed_data_only { json!({"First": "Archive"}) } else { json!({}) },
                "objects": if single_table || data_cross_schema || concurrent_create || mixed_case_dependency || existing_parent_data { json!([]) } else { json!([{"objectType": "SEQUENCE", "names": ["S"]}]) },
                "createTable": !data_only || scenario == "data",
                "content": if data_only {"dataOnly"} else if ddl_collision || concurrent_create || existing_parent_data {"structureAndData"} else {"structureOnly"},
                "mode": if concurrent_create {"overwrite"} else {"append"}, "batchSize": 100,
            }))
            .unwrap();
            let transfer_id = request.transfer_id.clone();
            let transfer_errors = std::sync::Mutex::new(Vec::new());
            let run = run_transfer(
                state.clone(),
                request.clone(),
                DatabaseType::Xugu,
                DatabaseType::Xugu,
                source_pool.clone(),
                target_pool.clone(),
                None,
                None,
                |progress| {
                    if let Some(error) = progress.error {
                        transfer_errors.lock().unwrap().push(error);
                    }
                },
            );
            let terminal = if scenario == "cancelled" {
                let cancel = async {
                    tokio::time::timeout(std::time::Duration::from_secs(5), async {
                        let source_log = run_directory.path().join("source.jsonl");
                        loop {
                            let log = std::fs::read_to_string(&source_log).unwrap_or_default();
                            if log.lines().any(|line| {
                                line.contains("\"object_type\": \"TABLE\"") && line.contains("\"name\": \"Second\"")
                            }) {
                                break;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                        }
                    })
                    .await
                    .unwrap();
                    super::super::transfer::set_cancelled(&transfer_id).await;
                };
                tokio::join!(run, cancel).0
            } else {
                run.await
            };
            let requests = |role| -> Vec<Value> {
                std::fs::read_to_string(run_directory.path().join(format!("{role}.jsonl")))
                    .unwrap_or_default()
                    .lines()
                    .map(|line| serde_json::from_str(line).unwrap())
                    .collect()
            };
            let source = requests("source");
            let target = requests("target");
            let table_reads: Vec<_> = source
                .iter()
                .filter(|request| {
                    request["method"] == "get_object_source" && request["params"]["object_type"] == "TABLE"
                })
                .map(|request| request["params"]["name"].as_str().unwrap())
                .collect();
            assert!(source.iter().all(|request| request["method"] != "get_table_ddl"));
            let writes: Vec<_> = target
                .iter()
                .filter_map(|request| request["params"]["sql"].as_str())
                .filter(|sql| !sql.trim_start().starts_with("SELECT"))
                .collect();
            assert!(
                target.iter().any(|request| request["params"]["sql"].as_str().is_some_and(|sql| {
                    sql.starts_with("SELECT s.SCHEMA_NAME, t.TABLE_NAME FROM ALL_TABLES")
                        && sql.contains("t.DB_ID = CURRENT_DB_ID")
                        && sql.contains("s.SCHEMA_NAME = 'Dst'")
                })),
                "{target:?}"
            );
            if matches!(scenario, "data" | "data owned") {
                assert!(table_reads.is_empty(), "{source:?}");
                assert!(
                    target
                        .iter()
                        .any(|request| request["method"] == "get_columns" && request["params"]["table"] == "Archive"),
                    "{target:?}"
                );
                assert!(matches!(terminal.status, TransferStatus::Done), "{transfer_errors:?}");
                assert_eq!(writes.len(), 1, "{writes:?}");
                assert!(writes[0].starts_with("INSERT INTO \"Dst\".\"Archive\""), "{writes:?}");
            } else if data_cross_schema {
                assert!(table_reads.is_empty(), "{source:?}");
                assert!(matches!(terminal.status, TransferStatus::Done), "{transfer_errors:?}");
                assert_eq!(writes.len(), 2, "{writes:?}");
                assert!(writes[0].starts_with("INSERT INTO \"Dst\".\"First\""), "{writes:?}");
                assert!(writes[1].starts_with("INSERT INTO \"Dst\".\"Second\""), "{writes:?}");
            } else if mixed_case_dependency {
                assert_eq!(table_reads, ["First", "Second"], "{source:?}");
                assert!(matches!(terminal.status, TransferStatus::Done), "{terminal:?}");
                assert_eq!(writes.len(), 3, "{writes:?}");
                assert!(writes[0].starts_with("CREATE TABLE \"Dst\".\"Second\""), "{writes:?}");
                assert!(writes[1].starts_with("CREATE TABLE \"Dst\".\"First\""), "{writes:?}");
                assert!(writes[2].contains("REFERENCES \"Dst\".\"Second\""), "{writes:?}");
            } else if existing_parent_data {
                assert_eq!(table_reads, ["First"], "{source:?}");
                assert!(matches!(terminal.status, TransferStatus::Done), "{terminal:?}");
                assert_eq!(writes.len(), 4, "{writes:?}");
                assert!(writes[0].starts_with("INSERT INTO \"Dst\".\"Second\""), "{writes:?}");
                assert!(writes[1].starts_with("CREATE TABLE \"Dst\".\"First\""), "{writes:?}");
                assert!(writes[2].contains("REFERENCES \"Dst\".\"Second\""), "{writes:?}");
                assert!(writes[3].starts_with("INSERT INTO \"Dst\".\"First\""), "{writes:?}");
            } else if self_reference {
                assert_eq!(table_reads, ["First"], "{source:?}");
                assert!(matches!(terminal.status, TransferStatus::Done), "{terminal:?}");
                assert_eq!(writes.len(), 2, "{writes:?}");
                assert!(writes[0].starts_with("CREATE TABLE \"Dst\".\"First\"") && writes[0].contains("PRIMARY KEY"));
                assert!(writes[1].contains("REFERENCES \"Dst\".\"First\" (\"ID\")"), "{writes:?}");
            } else if cycle
                || missing_dependency.is_some()
                || missing_evidence
                || missing_referenced_columns
                || unverified_parent_key.is_some()
            {
                let expected = if cycle {
                    "cyclic foreign keys"
                } else if missing_evidence {
                    "did not return foreign key dependencies"
                } else if missing_referenced_columns {
                    "returned incomplete foreign key dependencies"
                } else if let Some(expected) = unverified_parent_key {
                    expected
                } else {
                    missing_dependency.unwrap()
                };
                assert!(matches!(terminal.status, TransferStatus::Error), "{terminal:?}");
                assert!(terminal.error.as_deref().unwrap_or_default().contains(expected), "{terminal:?}");
                assert!(writes.is_empty(), "{scenario}: {writes:?}");
            } else if concurrent_create {
                assert_eq!(table_reads, ["First"], "{source:?}");
                assert!(matches!(terminal.status, TransferStatus::Error), "{terminal:?}");
                assert_eq!(writes.len(), 3, "{writes:?}");
                assert!(writes[0].starts_with("CREATE TABLE \"Dst\".\"First\""), "{writes:?}");
                assert!(writes[1].starts_with("TRUNCATE TABLE \"Dst\".\"Second\""), "{writes:?}");
                assert!(writes[2].starts_with("INSERT INTO \"Dst\".\"Second\""), "{writes:?}");
            } else if ddl_collision {
                let (failed_statement, collision) = if scenario == "index collision" {
                    ("CREATE INDEX", "index IDX already exists")
                } else if scenario == "create collision" {
                    ("CREATE TABLE", "constraint PK already exists")
                } else {
                    ("ALTER TABLE", "constraint FK already exists")
                };
                assert_eq!(table_reads, ["First"], "{scenario}: {source:?}");
                let first_create_failed = scenario == "create collision";
                assert_eq!(writes.len(), if first_create_failed { 1 } else { 2 }, "{scenario}: {writes:?}");
                assert!(writes[0].starts_with("CREATE TABLE \"Dst\".\"First\""), "{writes:?}");
                assert!(writes.last().unwrap().starts_with(failed_statement), "{writes:?}");
                assert!(source.iter().all(|request| request["method"] != "start_table_read"), "{source:?}");
                assert!(matches!(terminal.status, TransferStatus::Error), "{terminal:?}");
                assert_eq!(terminal.rows_transferred, 0);
                let errors = transfer_errors.lock().unwrap();
                let expected =
                    if first_create_failed { "Failed to create table" } else { "created with incomplete structure" };
                assert!(errors.iter().any(|error| error.contains(expected) && error.contains(collision)), "{errors:?}");
            } else if data_only || untrusted_target {
                let error = terminal.error.as_deref().unwrap_or_default();
                assert!(matches!(terminal.status, TransferStatus::Error), "{terminal:?}");
                assert!(writes.is_empty(), "{scenario}: {writes:?}");
                if untrusted_target {
                    assert_eq!(table_reads, ["First"], "{scenario}: {source:?}");
                    assert!(error.contains("permission denied"), "{error}");
                } else {
                    assert!(table_reads.is_empty(), "{source:?}");
                    assert!(error.contains("Dst.Archive"), "{error}");
                }
            } else {
                assert_eq!(table_reads, ["First", "Second"], "{scenario}: {:?}", terminal.error);
                if scenario == "complete" {
                    assert!(matches!(terminal.status, TransferStatus::Done), "{:?}", terminal.error);
                    assert_eq!(writes.len(), 4, "{writes:?}");
                    assert!(writes[0].contains("CREATE SEQUENCE \"Dst\".\"S\""), "{writes:?}");
                    assert!(writes[1].contains("CREATE TABLE \"Dst\".\"First\""), "{writes:?}");
                    assert!(writes[2].starts_with("ALTER TABLE \"Dst\".\"First\""), "{writes:?}");
                    assert!(writes[2].contains("REFERENCES \"pre\"\"Src\".\"P\""), "{writes:?}");
                    assert!(writes[3].contains("CREATE TABLE \"Dst\".\"Second\""), "{writes:?}");
                } else if scenario == "cancelled" {
                    assert!(matches!(terminal.status, TransferStatus::Cancelled), "{:?}", terminal.error);
                    assert!(writes.is_empty(), "{writes:?}");
                    assert!(!super::super::transfer::is_cancelled(&transfer_id).await);
                } else {
                    assert!(matches!(terminal.status, TransferStatus::Error), "{:?}", terminal.error);
                    assert!(terminal.error.as_deref().unwrap().contains("Second"), "{:?}", terminal.error);
                    assert!(writes.is_empty(), "{scenario}: {writes:?}");
                }
            }
            if untrusted_target
                || cycle
                || scenario == "complete"
                || self_reference
                || unverified_parent_key.is_some()
                || missing_dependency.is_some()
            {
                let preview = super::super::transfer::preview_transfer_ownership(
                    &state,
                    &request,
                    &DatabaseType::Xugu,
                    &DatabaseType::Xugu,
                    &source_pool,
                    &target_pool,
                )
                .await;
                if untrusted_target || cycle || unverified_parent_key.is_some() || missing_dependency.is_some() {
                    let error =
                        preview.expect_err("the preview must inspect the source when no exact target table exists");
                    let expected = if cycle {
                        "cyclic foreign keys"
                    } else {
                        unverified_parent_key.or(missing_dependency).unwrap_or("permission denied")
                    };
                    assert!(error.contains(expected), "{scenario}: {error}");
                } else {
                    let structure = preview.expect("the Xugu structure preview must succeed").structure.unwrap();
                    assert!(structure.tables.iter().all(|table| !table.preexisting), "{structure:?}");
                    let table_writes = if self_reference { &writes[..] } else { &writes[1..3] };
                    for &sql in table_writes {
                        assert!(structure.sql.contains(sql), "{}", structure.sql);
                    }
                    if scenario == "complete" {
                        assert!(writes[1].contains("INTERVAL DAY(2) TO SECOND(3)"), "{writes:?}");
                    }
                }
                let writes_after_preview = requests("target")
                    .iter()
                    .filter_map(|request| request["params"]["sql"].as_str())
                    .filter(|sql| !sql.trim_start().starts_with("SELECT"))
                    .count();
                assert_eq!(writes_after_preview, writes.len(), "the preview must be read-only");
            }
            state.shutdown(std::time::Duration::from_secs(1)).await;
        }
    }

    #[tokio::test]
    async fn cancel_during_foreign_key_sort_stops_before_any_table_work() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_dir(storage, directory.path().join("plugins")));

        for id in ["source", "target"] {
            let path = directory.path().join(format!("{id}.db"));
            crate::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
            let config: ConnectionConfig = serde_json::from_value(json!({
                "id": id,
                "name": id,
                "db_type": "sqlite",
                "host": path.to_str().unwrap(),
                "port": 0,
                "username": "",
                "password": "",
                "database": null,
                "one_time": false,
                "save_password": false,
                "read_only": false
            }))
            .unwrap();
            state.configs.write().await.insert(id.to_string(), config);
        }
        let source_pool = super::super::transfer::ensure_transfer_pool(&state, "source", "main", None).await.unwrap();
        let target_pool = super::super::transfer::ensure_transfer_pool(&state, "target", "main", None).await.unwrap();
        let request: TransferRequest = serde_json::from_value(json!({
            "transferId": uuid::Uuid::new_v4().to_string(),
            "sourceConnectionId": "source",
            "sourceDatabase": "main",
            "sourceSchema": "main",
            "targetConnectionId": "target",
            "targetDatabase": "main",
            "targetSchema": "main",
            "tables": ["a", "b"],
            "createTable": false,
            "dropTargetBeforeCreate": false,
            "dropTargetConfirmed": false,
            "content": "dataOnly",
            "objects": [],
            "mode": "append",
            "batchSize": 1000
        }))
        .unwrap();
        let transfer_id = request.transfer_id.clone();

        super::super::transfer::set_cancelled(&transfer_id).await;
        let sorted = super::super::transfer::sort_tables_by_fk_dependency_cancellable(
            &state,
            "source",
            "main",
            "main",
            &request.tables,
            true,
            Some(&transfer_id),
        )
        .await;
        assert_eq!(sorted.unwrap_err(), "Cancelled");

        let terminal = run_transfer(
            state,
            request,
            DatabaseType::Sqlite,
            DatabaseType::Sqlite,
            source_pool,
            target_pool,
            None,
            None,
            |_| {},
        )
        .await;
        assert!(terminal.terminal);
        assert!(matches!(terminal.status, TransferStatus::Cancelled));
        assert!(terminal.table.is_empty(), "cancel must be honoured before the per-table loop starts");
        assert!(!super::super::transfer::is_cancelled(&transfer_id).await, "cancel flag must be cleared");
    }
}

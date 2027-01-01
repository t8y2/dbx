use chrono::Utc;
use std::{
    fs::OpenOptions,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{watch, Mutex},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use super::{models::*, service::PARTIAL_SUFFIX, BackupService};
use crate::{
    connection::AppState,
    database_export::{self, DatabaseExportOutputCompression, DatabaseExportRequest, ExportStatus},
    models::connection::DatabaseType,
    query, schema,
};

const WORKER_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);

enum Worker {
    Background { next_heartbeat: Instant },
    Desktop,
}

impl BackupService {
    fn try_worker_lock(&self) -> std::io::Result<Option<std::fs::File>> {
        std::fs::create_dir_all(&self.store.directory)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.store.directory.join("worker.lock"))?;
        match fs2::FileExt::try_lock_exclusive(&file) {
            Ok(()) => Ok(Some(file)),
            Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Use the same scheduler as the headless worker when it cannot start.
    /// A slow export still holds the lock even if its heartbeat is stale.
    pub async fn serve_desktop_standby(&self, stop: CancellationToken) {
        loop {
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_secs(10)) => {}
            }
            if let Err(error) = self.try_desktop_standby(&stop).await {
                log::error!("[database-backup] desktop standby failed: {error}");
            }
        }
    }

    pub(super) async fn try_desktop_standby(&self, stop: &CancellationToken) -> Result<(), String> {
        while !stop.is_cancelled() {
            let Some(leader) = self.try_worker_lock().map_err(|error| error.to_string())? else {
                break;
            };
            if !self.store.has_pending_work().await? || !self.state.storage.inspect_data_migration().await?.is_ready() {
                break;
            }
            if stop.is_cancelled() {
                break;
            }
            // History deletions can still be in progress in the UI, outside the worker lock.
            self.store.recover_interrupted(false).await?;
            self.tick(stop, &mut Worker::Desktop).await?;
            // 队列有任务时继续处理，每次重新竞争锁，让恢复的后台进程也能接手
            drop(leader);
            tokio::task::yield_now().await;
        }
        Ok(())
    }

    pub(crate) async fn serve(&self, stop: CancellationToken, drain: CancellationToken) {
        let mut leader = None;
        let mut worker = Worker::Background { next_heartbeat: Instant::now() };
        let mut migration_ready = false;
        while !stop.is_cancelled() && !drain.is_cancelled() {
            if !migration_ready {
                migration_ready = match self.state.storage.inspect_data_migration().await {
                    Ok(status) => status.is_ready(),
                    Err(error) => {
                        log::warn!("[database-backup] waiting for data migration: {error}");
                        false
                    }
                };
            }
            if migration_ready && leader.is_none() {
                match self.try_worker_lock() {
                    Ok(Some(file)) => match self.store.recover().await {
                        Ok(()) => leader = Some(file),
                        Err(error) => log::error!("[database-backup] recovery failed: {error}"),
                    },
                    Ok(None) => {}
                    Err(error) => log::error!("[database-backup] worker lock failed: {error}"),
                }
            }
            if migration_ready && leader.is_some() && !drain.is_cancelled() {
                if let Err(error) = self.tick(&stop, &mut worker).await {
                    log::error!("[database-backup] scheduler failed: {error}");
                }
            }
            tokio::select! { _ = stop.cancelled() => break, _ = drain.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(2)) => {} }
        }
        // Dropping the locked handle transfers leadership, including after an unclean process exit.
        drop(leader);
    }

    async fn update_heartbeat_if_due(&self, worker: &mut Worker) -> Result<(), String> {
        let Worker::Background { next_heartbeat } = worker else {
            return Ok(());
        };
        if Instant::now() >= *next_heartbeat {
            self.store.heartbeat().await?;
            *next_heartbeat = Instant::now() + WORKER_HEARTBEAT_INTERVAL;
        }
        Ok(())
    }

    async fn tick(&self, stop: &CancellationToken, worker: &mut Worker) -> Result<(), String> {
        self.update_heartbeat_if_due(worker).await?;
        if stop.is_cancelled() {
            return Ok(());
        }
        self.store.enqueue_due().await?;
        if stop.is_cancelled() {
            return Ok(());
        }
        let Some(job) = self.store.claim(matches!(worker, Worker::Desktop)).await? else {
            return Ok(());
        };
        let state = Arc::new(AppState::new_with_plugin_dir(
            self.state.storage.clone(),
            self.state.storage.data_dir().join("plugins"),
        ));
        let cancellation = stop.child_token();
        if self.store.cancelled(job.run.id.clone()).await? {
            cancellation.cancel();
        }
        let (progress, receiver) = watch::channel(job.run.clone());
        // A periodic snapshot must not overwrite a newer file publication record.
        let progress_write = Arc::new(Mutex::new(()));
        let worker_progress_write = progress_write.clone();
        let service = self.clone();
        let worker_state = state.clone();
        let worker_cancel = cancellation.clone();
        let run_id = job.run.id.clone();
        let fallback = job.run.clone();
        let runtime = tokio::runtime::Handle::current();
        // SQL formatting and compression perform synchronous writes; keep them off async worker threads.
        let mut export = tokio::task::spawn_blocking(move || {
            runtime.block_on(service.execute(job, worker_state, worker_cancel, progress, &worker_progress_write))
        });
        let mut run = loop {
            tokio::select! {
                result = &mut export => break match result {
                    Ok(run) => run,
                    Err(error) => { let mut run = receiver.borrow().clone(); run.status = "failed".into(); run.error = Some(format!("Backup worker failed: {error}")); break run; }
                },
                _ = tokio::time::sleep(Duration::from_millis(500)) => {
                    if stop.is_cancelled() || self.store.cancelled(run_id.clone()).await.unwrap_or(true) {
                        cancellation.cancel();
                        database_export::set_export_cancelled(&run_id).await;
                    }
                    if let Err(error) = self.update_heartbeat_if_due(worker).await { log::error!("[database-backup] heartbeat failed: {error}"); cancellation.cancel(); }
                    let _write = progress_write.lock().await;
                    let latest = receiver.borrow().clone();
                    if let Err(error) = self.store.progress(latest).await { log::error!("[database-backup] progress persistence failed: {error}"); cancellation.cancel(); }
                }
            }
        };
        database_export::clear_export_cancelled(&run_id).await;
        state.shutdown(Duration::from_secs(3)).await;
        if run.status != "success" {
            if let Err(error) = self.cleanup(&mut run).await {
                run.error = Some(format!(
                    "{}; partial files retained: {error}",
                    run.error.as_deref().unwrap_or("Backup cancelled")
                ));
            }
        }
        run.completed_at = Some(Utc::now().to_rfc3339());
        let success = run.status == "success";
        self.store.finish(run).await?;
        if success {
            let snapshot = self.store.snapshot().await?;
            if let Some(schedule) = snapshot.schedules.iter().find(|s| Some(&s.id) == fallback.schedule_id.as_ref()) {
                if schedule.retention_count > 0 {
                    let ids = snapshot
                        .runs
                        .iter()
                        .filter(|r| r.schedule_id.as_ref() == Some(&schedule.id) && r.status == "success")
                        .skip(schedule.retention_count)
                        .map(|r| r.id.clone())
                        .collect();
                    self.delete_runs(ids).await?;
                }
            }
        }
        Ok(())
    }

    async fn execute(
        &self,
        mut job: Job,
        state: Arc<AppState>,
        stop: CancellationToken,
        progress: watch::Sender<BackupRun>,
        progress_write: &Mutex<()>,
    ) -> BackupRun {
        let result = self.export_job(&mut job, &state, &stop, &progress, progress_write).await;
        job.run.status = if stop.is_cancelled() {
            "cancelled"
        } else if result.is_ok() {
            "success"
        } else {
            "failed"
        }
        .into();
        job.run.error = result.err();
        if job.run.status == "success" {
            job.run.progress_percent = 100.0;
        }
        job.run
    }

    async fn export_job(
        &self,
        job: &mut Job,
        state: &Arc<AppState>,
        stop: &CancellationToken,
        progress: &watch::Sender<BackupRun>,
        progress_write: &Mutex<()>,
    ) -> Result<(), String> {
        check_cancel(stop)?;
        job.config.validate()?;
        self.validate_destination(&job.config.destination_directory)?;
        let connection = state
            .storage
            .load_connections()
            .await?
            .into_iter()
            .find(|c| c.id == job.config.connection_id)
            .ok_or("Saved backup connection is unavailable")?;
        let kind = connection.db_type;
        let agent_backup = matches!(kind, DatabaseType::Kingbase | DatabaseType::Dameng);
        if !agent_backup && !matches!(kind, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::OpenGauss) {
            return Err("This connection does not support consistent scheduled backups".into());
        }
        if !connection.save_password || connection.one_time {
            return Err("Unattended backups require a saved connection and saved credentials".into());
        }
        if agent_backup && !matches!(job.config.output_compression.as_str(), "none" | "gzip") {
            return Err("Only SQL and gzip backups are supported for this connection".into());
        }
        let postgres = matches!(kind, DatabaseType::Postgres | DatabaseType::OpenGauss | DatabaseType::Kingbase);
        let default_database = connection.database.clone();
        job.run.connection_name = connection.name.clone();
        state.configs.write().await.insert(connection.id.clone(), connection);
        check_cancel(stop)?;
        let available: Vec<String> = if kind == DatabaseType::Dameng {
            database_export::available_agent_backup_schemas(
                state,
                &job.config.connection_id,
                default_database.as_deref().unwrap_or(""),
                kind,
            )
            .await?
        } else {
            schema::list_databases_core(state, &job.config.connection_id)
                .await?
                .into_iter()
                .map(|d| d.name)
                .filter(|name| kind != DatabaseType::Kingbase || !system_database(name, true))
                .collect()
        };
        let databases = if job.config.databases.is_empty() {
            available
                .iter()
                .filter(|name| agent_backup || !system_database(name, postgres))
                .cloned()
                .collect::<Vec<_>>()
        } else {
            for name in &job.config.databases {
                if !available.contains(name) {
                    return Err(format!("Configured backup database is unavailable: {name}"));
                }
            }
            job.config.databases.clone()
        };
        if databases.is_empty() {
            return Err("No databases are available for this backup".into());
        }
        let mut sensitive = true;
        if kind == DatabaseType::Mysql && job.config.table_filter_mode != "all" {
            if let Ok(result) = query::execute_sql_statement(
                state,
                &job.config.connection_id,
                "",
                "SHOW VARIABLES LIKE 'lower_case_table_names'",
                None,
                None,
            )
            .await
            {
                sensitive = !result
                    .rows
                    .first()
                    .and_then(|r| r.get(1))
                    .is_some_and(|v| matches!(v.as_str(), Some("1" | "2")) || matches!(v.as_i64(), Some(1 | 2)));
            }
        }
        let directory = Path::new(&job.config.destination_directory).to_path_buf();
        let output = if let Some(pattern) = &job.directory_pattern {
            directory.join(render_template(pattern, &job.run, "", &job.time_zone, true)?)
        } else {
            directory
        };
        let mut included_count = 0;
        for (db_index, database) in databases.iter().enumerate() {
            check_cancel(stop)?;
            let schemas =
                database_export::list_database_backup_schemas_core(state, &job.config.connection_id, database).await?;
            if schemas.is_empty() {
                return Err(format!("Database {database} has no exportable schemas"));
            }
            // Metadata discovery may be slow; finish it before starting the snapshot idle timeout.
            let mut targets = Vec::new();
            let mut found_selected_tables = std::collections::HashSet::new();
            for schema_name in &schemas {
                check_cancel(stop)?;
                let mut selected_tables = Vec::new();
                let mut excluded_tables = Vec::new();
                if job.config.table_filter_mode != "all" {
                    let tables = schema::list_tables_core(
                        state,
                        &job.config.connection_id,
                        database,
                        schema_name,
                        None,
                        None,
                        None,
                        None,
                        None,
                    )
                    .await?;
                    let exact_names = job
                        .config
                        .selected_tables
                        .iter()
                        .filter(|target| target.database == *database && target.schema == *schema_name)
                        .map(|target| target.table.as_str())
                        .collect::<std::collections::HashSet<_>>();
                    for table in &tables {
                        if job.config.table_filter_mode == "selected" {
                            if exact_names.contains(table.name.as_str()) {
                                selected_tables.push(table.name.clone());
                                found_selected_tables.insert((schema_name.as_str(), table.name.clone()));
                            }
                            continue;
                        }
                        let matched = job
                            .config
                            .table_patterns
                            .iter()
                            .any(|p| matches_pattern(p, &table.name, database, schema_name, sensitive));
                        if matched {
                            if job.config.table_filter_mode == "include" {
                                selected_tables.push(table.name.clone());
                            } else {
                                excluded_tables.push(table.name.clone());
                            }
                        }
                    }
                    let included = if matches!(job.config.table_filter_mode.as_str(), "include" | "selected") {
                        selected_tables.len()
                    } else {
                        tables.len() - excluded_tables.len()
                    };
                    included_count += included;
                    if included == 0 {
                        continue;
                    }
                }
                targets.push((schema_name.clone(), selected_tables, excluded_tables));
            }
            if job.config.table_filter_mode == "selected" {
                let missing = job
                    .config
                    .selected_tables
                    .iter()
                    .filter(|target| {
                        target.database == *database
                            && !found_selected_tables.contains(&(target.schema.as_str(), target.table.clone()))
                    })
                    .map(|target| format!("{}.{}.{}", target.database, target.schema, target.table))
                    .collect::<Vec<_>>();
                if !missing.is_empty() {
                    return Err(format!("Selected backup tables are unavailable: {}", missing.join(", ")));
                }
            }
            if targets.is_empty() {
                continue;
            }
            check_cancel(stop)?;
            let snapshot = database_export::begin_database_backup_snapshot_core_for_export(
                state,
                &job.config.connection_id,
                database,
                Some(&job.run.id),
            )
            .await?;
            // Hold the snapshot across schema boundaries and final rollback,
            // including time spent persisting progress and closing metadata pools.
            let _keep_alive = query::keep_manual_transaction_alive(state, &snapshot.session_id).await?;
            let result = async {
                if agent_backup && snapshot.schemas != schemas {
                    return Err("The list of schemas changed while preparing the backup".to_owned());
                }
                for (schema_index, (schema_name, selected_tables, excluded_tables)) in targets.iter().enumerate() {
                    check_cancel(stop)?;
                    let stem = if schemas.len() > 1 { format!("{database}.{schema_name}") } else { database.clone() };
                    let name = render_template(
                        job.config.file_name_pattern.as_deref().unwrap_or(DEFAULT_FILE),
                        &job.run,
                        &stem,
                        &job.time_zone,
                        false,
                    )?;
                    let extension = match job.config.output_compression.as_str() {
                        "gzip" => "sql.gz",
                        "nb3" => "nb3",
                        _ => "sql",
                    };
                    let path = output.join(format!("{name}.{extension}"));
                    check_output_ancestors(&path, Path::new(&job.config.destination_directory))?;
                    // A file under its final name is a whole backup, even after a crash or a power cut.
                    let partial = partial_path(&path);
                    for taken in [&path, &partial] {
                        if taken.try_exists().map_err(|e| e.to_string())? {
                            return Err(format!("Backup file already exists: {}", taken.display()));
                        }
                    }
                    if job.run.files.iter().any(|f| Path::new(&f.file_path) == path) {
                        return Err("Backup filename template produced duplicate paths".into());
                    }
                    let file = BackupFile {
                        database: database.clone(),
                        schema: schema_name.clone(),
                        display_name: stem,
                        file_path: partial.to_string_lossy().into_owned(),
                        owned: false,
                    };
                    job.run.files.push(file.clone());
                    {
                        let _write = progress_write.lock().await;
                        progress.send_replace(job.run.clone());
                        self.store.progress(job.run.clone()).await?;
                    }
                    let request = DatabaseExportRequest {
                        export_id: job.run.id.clone(),
                        connection_id: job.config.connection_id.clone(),
                        database: database.clone(),
                        schema: schema_name.clone(),
                        file_path: file.file_path,
                        selected_tables: selected_tables.clone(),
                        selected_objects: None,
                        excluded_tables: excluded_tables.clone(),
                        include_structure: job.config.include_structure,
                        include_data: job.config.include_data,
                        include_objects: job.config.include_objects,
                        include_create_database: false,
                        drop_table_if_exists: job.config.drop_table_if_exists,
                        omit_auto_increment: false,
                        omit_database_qualifier: true,
                        preserve_original_language: false,
                        fail_on_error: true,
                        prevent_overwrite: true,
                        output_compression: match job.config.output_compression.as_str() {
                            "gzip" => DatabaseExportOutputCompression::Gzip,
                            "nb3" => DatabaseExportOutputCompression::Nb3,
                            _ => DatabaseExportOutputCompression::None,
                        },
                        insert_dialect: Default::default(),
                        insert_mode: Default::default(),
                        snapshot_session_id: Some(snapshot.session_id.clone()),
                        batch_size: 1000,
                        split_max_mb: None,
                        // Scheduled backups stay full-table exports; the manual
                        // dialog's rows-per-table preference must never shrink them (#14750).
                        row_limit_per_table: None,
                        row_limit_sort_column: None,
                        row_limit_sort_descending: false,
                    };
                    let terminal_cancelled = std::sync::atomic::AtomicBool::new(false);
                    let created = Arc::new(std::sync::atomic::AtomicBool::new(false));
                    let result = database_export::track_backup_destination(
                        partial.clone(),
                        created.clone(),
                        database_export::export_database_sql_core(state, &request, |event| {
                            if matches!(event.status, ExportStatus::Cancelled) {
                                terminal_cancelled.store(true, std::sync::atomic::Ordering::Relaxed);
                            }
                            let mut run = job.run.clone();
                            if let Some(file) = run.files.last_mut() {
                                file.owned = created.load(std::sync::atomic::Ordering::Relaxed);
                            }
                            let fraction = if matches!(event.status, ExportStatus::Done) {
                                1.0
                            } else if event.total_objects > 0 {
                                event.object_index as f64 / event.total_objects as f64
                            } else {
                                0.0
                            };
                            run.progress_percent = ((db_index as f64
                                + (schema_index as f64 + fraction) / targets.len() as f64)
                                / databases.len() as f64
                                * 100.0)
                                .min(99.0);
                            progress.send_replace(run);
                        }),
                    )
                    .await;
                    let created = created.load(std::sync::atomic::Ordering::Relaxed);
                    if created {
                        if let Some(file) = job.run.files.last_mut() {
                            file.owned = true;
                        }
                    } else {
                        // Preparation failures and external writers grant no file deletion authority.
                        job.run.files.pop();
                    }
                    result?;
                    if terminal_cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                        stop.cancel();
                    }
                    check_cancel(stop)?;
                    if !created {
                        return Err("The export did not create its backup file".into());
                    }

                    let _write = progress_write.lock().await;
                    job.run.progress_percent = progress.borrow().progress_percent;
                    let index = job.run.files.len() - 1;
                    // Record both names before moving the file. Recovery can show either,
                    // but cannot authorize deletion of an unconfirmed final file.
                    job.run.files.push(BackupFile {
                        file_path: path.to_string_lossy().into_owned(),
                        owned: false,
                        ..job.run.files[index].clone()
                    });
                    progress.send_replace(job.run.clone());
                    self.store.progress(job.run.clone()).await?;
                    let published = publish_backup_file(&partial, &path);
                    let mut final_file = job.run.files.pop().expect("pending publication");
                    published?;
                    final_file.owned = true;
                    job.run.files[index] = final_file;
                    progress.send_replace(job.run.clone());
                    self.store.progress(job.run.clone()).await?;
                }
                Ok::<_, String>(())
            }
            .await;
            let rollback = query::rollback_manual_transaction(state, &snapshot.session_id).await;
            result?;
            rollback?;
        }
        if job.config.table_filter_mode != "all" && included_count == 0 {
            return Err("No tables matched the backup table scope".into());
        }
        Ok(())
    }
}

fn partial_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(PARTIAL_SUFFIX);
    name.into()
}

/// Gives a complete file its final name, and never takes the place of another file.
pub(super) fn publish_backup_file(partial: &Path, path: &Path) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("Failed to complete backup file {}: {error}", path.display());
    OpenOptions::new().write(true).open(partial).and_then(|file| file.sync_all()).map_err(failed)?;
    let mut staged = tempfile::TempPath::try_from_path(partial).map_err(failed)?;
    // Backup history owns cleanup of the partial file if publication fails.
    staged.disable_cleanup(true);
    staged.persist_noclobber(path).map_err(|error| {
        if error.error.kind() == std::io::ErrorKind::AlreadyExists {
            format!("Backup file already exists: {}", path.display())
        } else {
            failed(error.error)
        }
    })
}

fn check_cancel(stop: &CancellationToken) -> Result<(), String> {
    if stop.is_cancelled() {
        Err("Backup cancelled".into())
    } else {
        Ok(())
    }
}

pub(crate) fn system_database(name: &str, postgres: bool) -> bool {
    let name = name.to_ascii_lowercase();
    if postgres {
        matches!(name.as_str(), "template0" | "template1")
    } else {
        matches!(name.as_str(), "information_schema" | "mysql" | "performance_schema" | "sys")
    }
}

fn check_output_ancestors(path: &Path, root: &Path) -> Result<(), String> {
    let relative = path.strip_prefix(root).map_err(|_| "Backup output escaped destination")?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err("Invalid backup output path".into());
        }
        current.push(component);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("Backup output contains a symbolic link".into())
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.to_string()),
            _ => {}
        }
    }
    Ok(())
}

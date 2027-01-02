use super::*;
use chrono::{DateTime, Utc};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

fn schedule(dir: &std::path::Path) -> BackupSchedule {
    serde_json::from_value(json!({
        "id":"daily", "name":"Daily backup", "enabled":true, "connectionId":"mysql", "databases":[],
        "destinationDirectory":dir.to_string_lossy(), "includeStructure":true, "includeData":true, "includeObjects":true,
        "frequency":"daily", "intervalHours":1, "timeOfDay":"02:30", "weekday":0, "retentionCount":2,
        "timeZone":"America/New_York", "createdAt":"2026-01-01T00:00:00Z", "updatedAt":"2026-01-01T00:00:00Z",
        "nextRunAt":"2026-01-01T00:00:00Z"
    })).unwrap()
}
fn utc(value: &str) -> DateTime<Utc> {
    value.parse().unwrap()
}
fn request(config: BackupConfig) -> RunRequest {
    RunRequest { schedule_id: None, config: Some(config), display_name: None, time_zone: None }
}

#[tokio::test]
async fn backup_worker_is_needed_for_enabled_schedules_or_active_runs() {
    let dir = tempfile::tempdir().unwrap();
    let store = BackupStore::new(dir.path());
    assert!(!store.needs_worker().await.unwrap());
    assert!(!store.state_exists().unwrap());
    store.snapshot().await.unwrap();
    assert!(!store.needs_worker().await.unwrap());

    let mut schedule = store.save_schedule(schedule(dir.path())).await.unwrap();
    assert!(store.needs_worker().await.unwrap());
    schedule.enabled = false;
    store.save_schedule(schedule.clone()).await.unwrap();
    assert!(!store.needs_worker().await.unwrap());

    store.enqueue(request(schedule.config)).await.unwrap();
    assert!(store.needs_worker().await.unwrap());
}

#[test]
fn wall_clock_schedule_handles_dst_and_does_not_repeat_ambiguous_time() {
    let dir = tempfile::tempdir().unwrap();
    let mut schedule = schedule(dir.path());
    assert_eq!(schedule.next_after(utc("2026-03-08T06:00:00Z")).unwrap(), utc("2026-03-08T07:00:00Z"));
    schedule.time_of_day = "01:30".into();
    assert_eq!(schedule.next_after(utc("2026-11-01T04:00:00Z")).unwrap(), utc("2026-11-01T05:30:00Z"));
    assert_eq!(schedule.next_after(utc("2026-11-01T05:31:00Z")).unwrap(), utc("2026-11-02T06:30:00Z"));
}

#[test]
fn hourly_uses_elapsed_time_and_weekly_uses_saved_zone() {
    let dir = tempfile::tempdir().unwrap();
    let mut schedule = schedule(dir.path());
    schedule.frequency = "hourly".into();
    assert_eq!(schedule.next_after(utc("2026-03-08T06:30:00Z")).unwrap(), utc("2026-03-08T07:30:00Z"));
    schedule.frequency = "weekly".into();
    schedule.time_zone = "Asia/Shanghai".into();
    assert_eq!(schedule.next_after(utc("2026-09-12T10:00:00Z")).unwrap(), utc("2026-09-12T18:30:00Z"));
}

#[test]
fn invalid_schedule_and_path_templates_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let mut schedule = schedule(dir.path());
    schedule.time_zone = "invalid/timezone".into();
    assert!(schedule.validate().is_err());
    for path in ["../escape", "/absolute", "C:\\escape", "safe/../escape", "a/", "a\\..\\b"] {
        assert!(super::models::validate_template(path, true).is_err(), "{path}");
    }
    assert!(super::models::validate_template("{date}/{schedule}/{runId}", true).is_ok());
    assert!(super::models::matches_pattern("app.public.user?", "users", "app", "public", true));
    assert!(!super::models::matches_pattern("PUBLIC.*", "users", "app", "public", true));
    assert!(super::models::matches_pattern("PUBLIC.*", "users", "app", "public", false));
    schedule.time_zone = "America/New_York".into();
    schedule.retention_count = 0;
    assert!(schedule.validate().is_ok());
    schedule.retention_count = 1000;
    assert!(schedule.validate().is_ok());
    schedule.retention_count = 1001;
    assert!(schedule.validate().is_err());
}

#[test]
fn exact_backup_scope_preserves_literal_names_and_rejects_empty_or_foreign_scope() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = schedule(dir.path()).config;
    let legacy = serde_json::to_value(&config).unwrap();
    assert!(legacy.get("selectedTables").is_none());
    assert!(serde_json::from_value::<BackupConfig>(legacy).unwrap().selected_tables.is_empty());
    config.table_filter_mode = "selected".into();
    assert!(config.validate().is_err());
    config.databases = vec!["app".into()];
    assert!(config.validate().is_err());
    config.selected_tables =
        vec![BackupTableTarget { database: "app".into(), schema: "a.b".into(), table: " odd*,?;客户'表 ".into() }];
    assert!(config.validate().is_ok());
    let roundtrip: BackupConfig = serde_json::from_value(serde_json::to_value(&config).unwrap()).unwrap();
    assert_eq!(roundtrip.selected_tables, config.selected_tables);
    config.selected_tables[0].database = "other".into();
    assert!(config.validate().unwrap_err().contains("outside"));
    config.selected_tables[0].database = "app".into();
    config.selected_tables[0].schema = String::new();
    assert!(config.validate().is_err());
}

#[test]
fn scheduled_backup_system_databases_filter_templates_for_postgres_and_opengauss() {
    assert!(super::engine::system_database("template0", true));
    assert!(super::engine::system_database("template1", true));
    assert!(super::engine::system_database("TEMPLATE0", true));
    assert!(!super::engine::system_database("my_db", true));
    assert!(super::engine::system_database("information_schema", false));
    assert!(super::engine::system_database("mysql", false));
    assert!(super::engine::system_database("performance_schema", false));
    assert!(super::engine::system_database("sys", false));
    assert!(!super::engine::system_database("my_db", false));
}

#[tokio::test]
async fn schedule_survives_reopen_and_rejects_stale_edit() {
    let dir = tempfile::tempdir().unwrap();
    let store = BackupStore::new(dir.path());
    let first = store.save_schedule(schedule(dir.path())).await.unwrap();
    let mut next = first.clone();
    next.name = "Renamed".into();
    store.save_schedule(next).await.unwrap();
    assert!(store.save_schedule(first).await.unwrap_err().contains("changed"));
    let reopened = BackupStore::new(dir.path()).snapshot().await.unwrap();
    assert_eq!(reopened.schedules[0].name, "Renamed");
    assert!(DateTime::parse_from_rfc3339(&reopened.schedules[0].next_run_at).unwrap().with_timezone(&Utc) > Utc::now());
}

#[tokio::test]
async fn migration_is_atomic_idempotent_and_keeps_only_one_catchup_job() {
    let dir = tempfile::tempdir().unwrap();
    let store = BackupStore::new(dir.path());
    let mut invalid = schedule(dir.path());
    invalid.time_zone = "bad".into();
    assert!(store.migrate(Migration { schedules: vec![schedule(dir.path()), invalid], runs: vec![] }).await.is_err());
    assert!(!store.snapshot().await.unwrap().migrated);
    store.migrate(Migration { schedules: vec![schedule(dir.path())], runs: vec![] }).await.unwrap();
    store.migrate(Migration::default()).await.unwrap();
    let (a, b) = tokio::join!(store.enqueue_due(), store.enqueue_due());
    a.unwrap();
    b.unwrap();
    let snapshot = store.snapshot().await.unwrap();
    assert!(snapshot.migrated);
    assert_eq!(snapshot.schedules.len(), 1);
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.runs[0].trigger, "scheduled");
    assert!(utc(&snapshot.schedules[0].next_run_at) > Utc::now());
    assert!(store.delete_schedule("daily".into()).await.is_err());
}

#[tokio::test]
async fn concurrent_manual_requests_do_not_duplicate_a_schedule() {
    let dir = tempfile::tempdir().unwrap();
    let store = BackupStore::new(dir.path());
    store.save_schedule(schedule(dir.path())).await.unwrap();
    let req = RunRequest { schedule_id: Some("daily".into()), config: None, display_name: None, time_zone: None };
    let (left, right) = tokio::join!(store.enqueue(req.clone()), store.enqueue(req));
    assert_ne!(left.is_ok(), right.is_ok());
    assert_eq!(store.snapshot().await.unwrap().runs.len(), 1);
}

#[tokio::test]
async fn recovery_preserves_queued_jobs_and_marks_orphaned_running_jobs_failed() {
    let dir = tempfile::tempdir().unwrap();
    let store = BackupStore::new(dir.path());
    let run = store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    store.recover().await.unwrap();
    assert_eq!(store.claim(false).await.unwrap().unwrap().run.id, run.id);
    store.recover().await.unwrap();
    assert!(store.claim(false).await.unwrap().is_none());
    let recovered = &store.snapshot().await.unwrap().runs[0];
    assert_eq!(recovered.status, "failed");
    assert!(recovered.error.as_ref().unwrap().contains("interrupted"));
}

async fn service(dir: &std::path::Path, root: Option<std::path::PathBuf>) -> BackupService {
    let storage = crate::persistence::test_storage::open(&dir.join("dbx.db")).await.unwrap();
    BackupService::new(Arc::new(crate::connection::AppState::new(storage)), dir, root)
}

fn settle_file(path: &std::path::Path) {
    let settled = std::time::SystemTime::now() - LOCAL_BACKUP_STABILITY_WINDOW - Duration::from_secs(5);
    std::fs::File::options().write(true).open(path).unwrap().set_modified(settled).unwrap();
}

#[tokio::test]
async fn web_rejects_external_directories_and_untrusted_history_import() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let service = service(dir.path(), Some(root.clone())).await;
    assert!(service.command(BackupCommand::Save { schedule: schedule(dir.path()) }).await.is_err());
    assert!(service
        .command(BackupCommand::Migrate { migration: Migration { schedules: vec![schedule(&root)], runs: vec![] } })
        .await
        .is_err());
    service.command(BackupCommand::Save { schedule: schedule(&root) }).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert_eq!(snapshot.schedules.len(), 1);
}

#[tokio::test]
async fn deletion_only_removes_recorded_files_within_the_backup_root() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let service = service(dir.path(), Some(root.clone())).await;
    let inside = root.join("test.sql");
    std::fs::write(&inside, "SELECT 1;").unwrap();
    settle_file(&inside);
    let outside = dir.path().join("outside.sql");
    std::fs::write(&outside, "keep").unwrap();
    settle_file(&outside);
    let mut run = service.store.enqueue(request(schedule(&root).config)).await.unwrap();
    service.store.claim(false).await.unwrap();
    run.status = "success".into();
    run.files = vec![BackupFile {
        database: "app".into(),
        schema: "app".into(),
        display_name: "test".into(),
        file_path: outside.to_string_lossy().into_owned(),
        owned: true,
    }];
    service.store.finish(run.clone()).await.unwrap();
    assert!(service.file(&run.id, 0).await.is_err());
    assert!(service.delete_runs(vec![run.id.clone()]).await.is_err());
    assert!(outside.exists());
    assert!(inside.exists());
    run.files[0].file_path = inside.to_string_lossy().into_owned();
    run.files[0].owned = false;
    service.store.finish(run.clone()).await.unwrap();
    assert!(service.delete_runs(vec![run.id.clone()]).await.is_err());
    assert!(inside.exists());
    run.files[0].owned = true;
    service.store.finish(run.clone()).await.unwrap();
    assert_eq!(service.file(&run.id, 0).await.unwrap(), inside.canonicalize().unwrap());
    assert!(service.file(&run.id, 1).await.is_err());
    assert!(service.file("unknown", 0).await.is_err());
    service.delete_runs(vec![run.id]).await.unwrap();
    assert!(!inside.exists());
    assert!(outside.exists());
    assert!(service.store.snapshot().await.unwrap().runs.is_empty());
}

#[tokio::test]
async fn imported_backups_restore_from_their_folder_and_are_never_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let downloads = dir.path().join("downloads");
    std::fs::create_dir(&downloads).unwrap();
    let dump = downloads.join("before-upgrade.sql.gz");
    std::fs::write(&dump, "not inspected").unwrap();
    settle_file(&dump);
    let import = |path: &std::path::Path| BackupCommand::Import { files: vec![path.to_string_lossy().into_owned()] };

    let imported = service.command(import(&dump)).await.unwrap();
    let run: BackupRun = serde_json::from_value(imported[0].clone()).unwrap();
    assert_eq!((run.source.as_str(), run.status.as_str()), (IMPORTED_SOURCE, "success"));
    assert_eq!(run.files[0].display_name, "before-upgrade.sql.gz");
    assert!(!run.files[0].owned);
    assert_eq!(service.file(&run.id, 0).await.unwrap(), dump.canonicalize().unwrap());

    assert!(service.command(import(&dump)).await.unwrap_err().contains("already in the history"));
    let notes = downloads.join("notes.txt");
    std::fs::write(&notes, "x").unwrap();
    assert!(service.command(import(&notes)).await.unwrap_err().contains("Unsupported"));
    assert!(service.command(import(&downloads)).await.is_err());

    service.delete_runs(vec![run.id]).await.unwrap();
    assert!(dump.exists());
    assert!(service.store.snapshot().await.unwrap().runs.is_empty());
}

#[tokio::test]
async fn imported_navicat_archives_record_their_source_and_web_imports_stay_in_the_root() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let service = service(dir.path(), Some(root.clone())).await;
    let write_archive = |path: &std::path::Path| {
        let mut writer = crate::navicat_nb3::Nb3ExportWriter::new(
            std::fs::File::create(path).unwrap(),
            None,
            crate::models::connection::DatabaseType::Postgres,
            "shop",
            "sales",
        )
        .unwrap();
        writer.write_all(b"CREATE TABLE \"sales\".\"orders\" (\"id\" int);\n").unwrap();
        writer.finish().unwrap();
    };

    let outside = dir.path().join("outside.nb3");
    write_archive(&outside);
    let files = vec![outside.to_string_lossy().into_owned()];
    assert!(service
        .command(BackupCommand::Import { files })
        .await
        .unwrap_err()
        .contains("outside the server backup root"));

    let archive = root.join("navicat.nb3");
    write_archive(&archive);
    settle_file(&archive);
    let files = vec![archive.to_string_lossy().into_owned()];
    let imported = service.command(BackupCommand::Import { files }).await.unwrap();
    let run: BackupRun = serde_json::from_value(imported[0].clone()).unwrap();
    let file = &run.files[0];
    assert_eq!(
        (file.database.as_str(), file.schema.as_str(), file.display_name.as_str()),
        ("shop", "sales", "shop.sales")
    );
    assert_eq!(service.file(&run.id, 0).await.unwrap(), archive.canonicalize().unwrap());
}

#[test]
fn backup_publication_keeps_an_existing_destination() {
    let dir = tempfile::tempdir().unwrap();
    let (partial, path) = (dir.path().join("app.sql.partial"), dir.path().join("app.sql"));
    std::fs::write(&partial, "SELECT 1;").unwrap();
    super::engine::publish_backup_file(&partial, &path).unwrap();
    assert!(!partial.exists());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "SELECT 1;");
    std::fs::write(&partial, "SELECT 2;").unwrap();
    assert!(super::engine::publish_backup_file(&partial, &path).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "SELECT 1;");
    assert_eq!(std::fs::read_to_string(&partial).unwrap(), "SELECT 2;");
}

#[tokio::test]
async fn backup_publication_records_the_final_path_even_if_the_worker_stops() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let service = service(dir.path(), None).await;
    let partial = root.join("app.sql.partial");
    let final_path = root.join("app.sql");
    std::fs::write(&partial, "SELECT 1;").unwrap();
    let mut run = service.store.enqueue(request(schedule(&root).config)).await.unwrap();
    service.store.claim(false).await.unwrap();
    let file = BackupFile {
        database: "app".into(),
        schema: "app".into(),
        display_name: "app".into(),
        file_path: partial.to_string_lossy().into_owned(),
        owned: true,
    };
    run.files =
        vec![file.clone(), BackupFile { file_path: final_path.to_string_lossy().into_owned(), owned: false, ..file }];
    service.store.progress(run.clone()).await.unwrap();
    super::engine::publish_backup_file(&partial, &final_path).unwrap();

    service.store.recover().await.unwrap();

    let recovered = service.store.snapshot().await.unwrap().runs.pop().unwrap();
    assert_eq!(recovered.status, "failed");
    assert_eq!(std::path::Path::new(&recovered.files[1].file_path), final_path);
    assert!(!recovered.files[1].owned);
    assert!(service.file(&run.id, 1).await.is_err());
    assert!(service.delete_runs(vec![run.id]).await.is_err());
    assert_eq!(std::fs::read_to_string(final_path).unwrap(), "SELECT 1;");
}

#[tokio::test]
async fn what_an_interrupted_run_left_can_be_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let service = service(dir.path(), None).await;
    let partial = root.join("app.sql.gz.partial");
    std::fs::write(&partial, "half").unwrap();
    let mut run = service.store.enqueue(request(schedule(&root).config)).await.unwrap();
    service.store.claim(false).await.unwrap();
    run.files = vec![BackupFile {
        database: "app".into(),
        schema: "app".into(),
        display_name: "app".into(),
        file_path: partial.to_string_lossy().into_owned(),
        owned: true,
    }];
    service.store.progress(run.clone()).await.unwrap();
    service.store.recover().await.unwrap();
    assert!(service.file(&run.id, 0).await.is_err(), "not a backup to restore");
    service.delete_runs(vec![run.id]).await.unwrap();
    assert!(!partial.exists());
}

#[tokio::test]
async fn deletion_removes_emptied_run_directories_but_keeps_shared_ones_and_the_root() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    let run_dir = root.join("dbx-backup__daily__20261020023000__abcd1234");
    let nested = root.join("2026").join("10").join("20");
    let shared = root.join("shared");
    for path in [&run_dir, &nested, &shared] {
        std::fs::create_dir_all(path).unwrap();
    }
    let user_file = shared.join("notes.txt");
    std::fs::write(&user_file, "keep").unwrap();
    let files = [run_dir.join("app.sql"), nested.join("app.sql.gz"), shared.join("app.sql"), root.join("flat.sql")];
    for file in &files {
        std::fs::write(file, "SELECT 1;").unwrap();
    }
    let service = service(dir.path(), Some(root.clone())).await;
    let mut run = service.store.enqueue(request(schedule(&root).config)).await.unwrap();
    service.store.claim(false).await.unwrap();
    run.status = "success".into();
    run.files = files
        .iter()
        .map(|file| BackupFile {
            database: "app".into(),
            schema: "app".into(),
            display_name: "app".into(),
            file_path: file.to_string_lossy().into_owned(),
            owned: true,
        })
        .collect();
    service.store.finish(run.clone()).await.unwrap();
    service.delete_runs(vec![run.id]).await.unwrap();
    assert!(files.iter().all(|file| !file.exists()));
    assert!(!run_dir.exists());
    assert!(!root.join("2026").exists());
    assert!(user_file.exists());
    assert!(root.is_dir());
}

#[tokio::test]
async fn snapshot_skips_local_discovery_while_explicit_discovery_deduplicates_and_blocks_symlinks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    let nested = root.join("prod").join("2026");
    std::fs::create_dir_all(&nested).unwrap();

    let recorded = root.join("already-recorded.sql");
    let top_gz = root.join("prod-dump.sql.gz");
    let nested_sql = nested.join("orders.sql");
    let zip_pkg = root.join("split-export.zip");
    let partial = root.join("incomplete.sql.gz.partial");
    let hidden = root.join(".hidden.sql");
    let ignored_txt = root.join("readme.txt");
    let outside = dir.path().join("outside-secret.sql");
    let outside_dir = dir.path().join("outside-dir");
    std::fs::create_dir(&outside_dir).unwrap();
    let outside_dir_sql = outside_dir.join("leak.sql");

    for path in [&recorded, &top_gz, &nested_sql, &zip_pkg, &partial, &hidden, &ignored_txt, &outside, &outside_dir_sql]
    {
        std::fs::write(path, "SELECT 1;").unwrap();
        settle_file(path);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("symlink-file.sql")).unwrap();
        std::os::unix::fs::symlink(&outside_dir, root.join("symlink-dir")).unwrap();
    }

    let service = service(dir.path(), Some(root.clone())).await;
    let mut existing = service.store.enqueue(request(schedule(&root).config)).await.unwrap();
    service.store.claim(false).await.unwrap();
    existing.status = "success".into();
    existing.files = vec![BackupFile {
        database: "app".into(),
        schema: "app".into(),
        display_name: "app".into(),
        file_path: recorded.to_string_lossy().into_owned(),
        owned: true,
    }];
    service.store.finish(existing.clone()).await.unwrap();

    // Hot snapshot poll must stay pure SQLite and never trigger local directory discovery.
    let snapshot = service.command(BackupCommand::Snapshot).await.unwrap();
    let snapshot_runs: Vec<BackupRun> = serde_json::from_value(snapshot["runs"].clone()).unwrap();
    assert_eq!(snapshot_runs.len(), 1);
    assert_eq!(snapshot_runs[0].id, existing.id);

    // Explicit discovery returns only settled, unrecorded, non-symlink backup files.
    let first = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let second = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(first).unwrap();
    let runs_again: Vec<BackupRun> = serde_json::from_value(second).unwrap();

    let names: std::collections::HashSet<&str> = runs.iter().map(|run| run.schedule_name.as_str()).collect();
    assert_eq!(runs.len(), 3);
    assert!(names.contains("prod-dump.sql.gz"));
    assert!(names.contains("prod/2026/orders.sql"));
    assert!(names.contains("split-export.zip"));
    assert!(!names.contains(".hidden.sql"));
    assert!(!names.contains("readme.txt"));
    assert!(!names.contains("symlink-file.sql"));
    assert!(!names.contains("symlink-dir/leak.sql"));

    // IDs are deterministic across refreshes so the UI does not reset selection/expansion.
    let ids_first: Vec<&str> = runs.iter().map(|r| r.id.as_str()).collect();
    let ids_second: Vec<&str> = runs_again.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids_first, ids_second);

    let gz_run = runs.iter().find(|r| r.schedule_name == "prod-dump.sql.gz").unwrap();
    assert!(gz_run.id.starts_with(service::LOCAL_DISCOVERED_ID_PREFIX));
    assert_eq!((gz_run.source.as_str(), gz_run.status.as_str()), (IMPORTED_SOURCE, "success"));
    assert!(!gz_run.desktop_fallback);
    assert!(!gz_run.files[0].owned);
    assert_eq!(service.file(&gz_run.id, 0).await.unwrap(), top_gz.canonicalize().unwrap());
    assert!(service.file(&gz_run.id, 1).await.is_err());

    let nested_run = runs.iter().find(|r| r.schedule_name == "prod/2026/orders.sql").unwrap();
    assert_eq!(service.file(&nested_run.id, 0).await.unwrap(), nested_sql.canonicalize().unwrap());
}

#[tokio::test]
async fn discovered_local_backups_support_desktop_default_backups_dir_without_creating_it() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let default_backups = dir.path().join("backups");
    assert!(!default_backups.exists());

    let empty = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let empty_runs: Vec<BackupRun> = serde_json::from_value(empty).unwrap();
    assert!(empty_runs.is_empty());
    assert!(!default_backups.exists());

    std::fs::create_dir(&default_backups).unwrap();
    let prod_gz = default_backups.join("prod_backup.sql.gz");
    std::fs::write(&prod_gz, "dummy").unwrap();
    settle_file(&prod_gz);

    let populated = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(populated).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].schedule_name, "prod_backup.sql.gz");
    assert_eq!(service.file(&runs[0].id, 0).await.unwrap(), prod_gz.canonicalize().unwrap());
}

#[tokio::test]
async fn deleting_discovered_local_backup_preserves_file_and_rediscovers_after_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let prod_gz = root.join("prod_385mb.sql.gz");
    std::fs::write(&prod_gz, "v1-payload").unwrap();
    settle_file(&prod_gz);

    let service = service(dir.path(), Some(root.clone())).await;
    let initial = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(initial).unwrap();
    assert_eq!(runs.len(), 1);
    let local_id = runs[0].id.clone();

    service.command(BackupCommand::DeleteRuns { ids: vec![local_id] }).await.unwrap();
    // Deleting a discovered entry from history must never delete the user's file on disk.
    assert!(prod_gz.exists());
    let after_delete = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(after_delete).unwrap();
    assert!(runs.is_empty());

    // Replacing the file on disk with a new dump (different size/mtime) rediscovers it once settled.
    std::fs::write(&prod_gz, "v2-payload-replaced-content").unwrap();
    settle_file(&prod_gz);
    let after_replace = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(after_replace).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].schedule_name, "prod_385mb.sql.gz");
}

#[tokio::test]
async fn renaming_discovered_local_backup_persists_name_and_deletion_still_preserves_file() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let prod_gz = root.join("prod.sql.gz");
    std::fs::write(&prod_gz, "SELECT 1;").unwrap();
    settle_file(&prod_gz);

    let service = service(dir.path(), Some(root.clone())).await;
    let initial = service.command(BackupCommand::DiscoverLocalBackups).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(initial).unwrap();
    let local_id = runs[0].id.clone();

    service.command(BackupCommand::Rename { id: local_id.clone(), name: "Production Snapshot".into() }).await.unwrap();
    let renamed = service.command(BackupCommand::Snapshot).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(renamed["runs"].clone()).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].id, local_id);
    assert_eq!(runs[0].display_name.as_deref(), Some("Production Snapshot"));
    assert_eq!(runs[0].source, IMPORTED_SOURCE);
    assert!(!runs[0].files[0].owned);
    assert_eq!(service.file(&local_id, 0).await.unwrap(), prod_gz.canonicalize().unwrap());

    // Once persisted in SQLite, explicit local discovery must not duplicate the renamed backup.
    let discovered_after_rename: Vec<BackupRun> =
        serde_json::from_value(service.command(BackupCommand::DiscoverLocalBackups).await.unwrap()).unwrap();
    assert!(discovered_after_rename.is_empty());

    service.command(BackupCommand::DeleteRuns { ids: vec![local_id] }).await.unwrap();
    assert!(prod_gz.exists());
    let after_delete = service.command(BackupCommand::Snapshot).await.unwrap();
    let runs: Vec<BackupRun> = serde_json::from_value(after_delete["runs"].clone()).unwrap();
    assert!(runs.is_empty());
    let discovered_after_delete: Vec<BackupRun> =
        serde_json::from_value(service.command(BackupCommand::DiscoverLocalBackups).await.unwrap()).unwrap();
    assert!(discovered_after_delete.is_empty());
}

#[tokio::test]
async fn local_discovery_bounds_read_dir_iteration_at_entry_cap() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    for index in 0..30 {
        let file = root.join(format!("backup-{index:02}.sql"));
        std::fs::write(&file, "SELECT 1;").unwrap();
        settle_file(&file);
    }

    let service = service(dir.path(), Some(root)).await;
    let (discovered, scanned_entries) =
        service.discover_local_runs_with_limits(&[], std::time::SystemTime::now(), true, 10, 500).await.unwrap();
    assert_eq!(scanned_entries, 10);
    assert_eq!(discovered.len(), 10);
}

#[tokio::test]
async fn fresh_local_backups_are_skipped_by_discovery_and_rejected_on_restore_until_settled() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let copying = root.join("in-progress.sql.gz");
    std::fs::write(&copying, "partial").unwrap();
    let mtime = std::fs::metadata(&copying).unwrap().modified().unwrap();

    let service = service(dir.path(), Some(root.clone())).await;
    // Unsettled file must not appear as a completed local backup.
    assert!(service.discover_local_runs_at(&[], mtime, true).await.unwrap().is_empty());
    let just_before_window = mtime + LOCAL_BACKUP_STABILITY_WINDOW - Duration::from_millis(100);
    assert!(service.discover_local_runs_at(&[], just_before_window, true).await.unwrap().is_empty());

    // Once settled, discovery exposes it and restore resolves it.
    let settled = mtime + LOCAL_BACKUP_STABILITY_WINDOW + Duration::from_secs(1);
    let discovered = service.discover_local_runs_at(&[], settled, true).await.unwrap();
    assert_eq!(discovered.len(), 1);
    let local_id = discovered[0].id.clone();
    assert_eq!(service.file_at(&local_id, 0, settled).await.unwrap(), copying.canonicalize().unwrap());

    // Restoring the same ID directly while its mtime is still fresh must be rejected explicitly.
    let err = service.file_at(&local_id, 0, mtime).await.unwrap_err();
    assert!(err.contains("modified too recently"), "got: {err}");

    // Future mtime (clock skew / concurrent write) is also treated as unsettled.
    let future = mtime - Duration::from_secs(30);
    assert!(service.discover_local_runs_at(&[], future, true).await.unwrap().is_empty());
    assert!(service.file_at(&local_id, 0, future).await.unwrap_err().contains("modified too recently"));
}

#[tokio::test]
async fn imported_zip_backups_pass_import_and_checked_file_once_settled() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("backups");
    std::fs::create_dir(&root).unwrap();
    let zip_backup = root.join("split-export.zip");
    std::fs::write(&zip_backup, b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0").unwrap();
    let mtime = std::fs::metadata(&zip_backup).unwrap().modified().unwrap();

    let service = service(dir.path(), Some(root.clone())).await;
    let imported = service
        .command(BackupCommand::Import { files: vec![zip_backup.to_string_lossy().into_owned()] })
        .await
        .unwrap();
    let run: BackupRun = serde_json::from_value(imported[0].clone()).unwrap();
    assert_eq!((run.source.as_str(), run.status.as_str()), (IMPORTED_SOURCE, "success"));
    assert_eq!(run.files[0].display_name, "split-export.zip");
    assert!(!run.files[0].owned);

    // Unsettled imported .zip is rejected on restore; settled .zip passes checked_file.
    assert!(service.file_at(&run.id, 0, mtime).await.unwrap_err().contains("modified too recently"));
    let settled = mtime + LOCAL_BACKUP_STABILITY_WINDOW + Duration::from_secs(1);
    assert_eq!(service.file_at(&run.id, 0, settled).await.unwrap(), zip_backup.canonicalize().unwrap());

    // Deleting an imported .zip removes history without deleting the archive on disk.
    service.delete_runs(vec![run.id]).await.unwrap();
    assert!(zip_backup.exists());
    assert!(service.store.snapshot().await.unwrap().runs.is_empty());
}

#[tokio::test]
async fn draining_transfers_leadership_without_cancelling_and_cancel_survives_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let run = service.store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    assert!(service.store.cancel(run.id.clone()).await.unwrap());
    let first_stop = CancellationToken::new();
    let first_drain = CancellationToken::new();
    let second_stop = CancellationToken::new();
    let first = service.start_with_drain(first_stop.clone(), first_drain.clone());
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snapshot = service.store.snapshot().await.unwrap();
            if snapshot.heartbeat.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let probe =
        std::fs::OpenOptions::new().read(true).write(true).open(service.store.directory.join("worker.lock")).unwrap();
    assert!(fs2::FileExt::try_lock_exclusive(&probe).is_err());
    let second = service.start(second_stop.clone());
    tokio::time::sleep(Duration::from_millis(100)).await;
    first_drain.cancel();
    tokio::time::timeout(Duration::from_secs(5), first).await.unwrap().unwrap();
    assert!(!first_stop.is_cancelled());
    let previous = service.store.snapshot().await.unwrap().heartbeat;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if service.store.snapshot().await.unwrap().heartbeat != previous {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert!(fs2::FileExt::try_lock_exclusive(&probe).is_err());
    second_stop.cancel();
    second.await.unwrap();
    fs2::FileExt::try_lock_exclusive(&probe).unwrap();
    fs2::FileExt::unlock(&probe).unwrap();
    let snapshot = BackupStore::new(dir.path()).snapshot().await.unwrap();
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.runs[0].status, "cancelled");
}

#[tokio::test]
async fn desktop_can_pick_up_a_queued_job_when_the_child_never_started() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let run = service.store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    let initial = service.store.snapshot().await.unwrap();
    assert!(initial.heartbeat.is_none());
    assert_eq!(initial.queued_run_ids, [run.id.as_str()]);

    // A missing saved connection must surface as an actual failure, not an endless 0% task.
    service.try_desktop_standby(&CancellationToken::new()).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert!(snapshot.queued_run_ids.is_empty());
    assert!(snapshot.heartbeat.is_none(), "desktop work must not impersonate the background worker");
    assert!(snapshot.runs[0].desktop_fallback);
    assert_eq!(snapshot.runs[0].status, "failed");
    assert_eq!(snapshot.runs[0].error.as_deref(), Some("Saved backup connection is unavailable"));
    assert!(service.store.claim(false).await.unwrap().is_none());
}

#[tokio::test]
async fn desktop_drains_a_batch_before_the_next_idle_check() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    for _ in 0..2 {
        service.store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    }
    service.try_desktop_standby(&CancellationToken::new()).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert!(snapshot.queued_run_ids.is_empty());
    assert_eq!(snapshot.runs.len(), 2);
    assert!(snapshot.runs.iter().all(|run| run.error.as_deref() == Some("Saved backup connection is unavailable")));
}

#[tokio::test]
async fn desktop_schedules_due_backups_once_even_when_the_queue_is_empty() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let mut due = schedule(dir.path());
    due.frequency = "hourly".into();
    due.next_run_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let disabled = plan_with_id(dir.path(), "disabled");
    let mut future = schedule(dir.path());
    future.id = "future".into();
    future.next_run_at = (Utc::now() + chrono::Duration::days(1)).to_rfc3339();
    service.store.migrate(Migration { schedules: vec![due, disabled, future], runs: vec![] }).await.unwrap();

    let stop = CancellationToken::new();
    let lock = std::fs::File::create(service.store.directory.join("worker.lock")).unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    service.try_desktop_standby(&stop).await.unwrap();
    assert!(service.store.snapshot().await.unwrap().runs.is_empty());
    drop(lock);

    let stopped = CancellationToken::new();
    stopped.cancel();
    service.try_desktop_standby(&stopped).await.unwrap();
    assert!(service.store.snapshot().await.unwrap().runs.is_empty());

    service.try_desktop_standby(&stop).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert_eq!(snapshot.runs.len(), 1);
    let run = &snapshot.runs[0];
    assert_eq!(run.schedule_id.as_deref(), Some("daily"));
    assert_eq!(run.trigger, "scheduled");
    assert_eq!(run.error.as_deref(), Some("Saved backup connection is unavailable"));
    let advanced = snapshot.schedules.iter().find(|s| s.id == "daily").unwrap();
    assert!(utc(&advanced.next_run_at) > Utc::now());

    // A subsequent desktop check and a restarted scheduler must see the same advancement.
    service.try_desktop_standby(&stop).await.unwrap();
    let reopened = BackupStore::new(dir.path());
    reopened.enqueue_due().await.unwrap();
    assert_eq!(reopened.snapshot().await.unwrap().runs.len(), 1);
}

#[tokio::test]
async fn desktop_does_not_double_book_a_due_schedule_with_a_manual_run() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let mut due = schedule(dir.path());
    due.next_run_at = (Utc::now() - chrono::Duration::minutes(1)).to_rfc3339();
    service.store.migrate(Migration { schedules: vec![due], runs: vec![] }).await.unwrap();
    let manual = service
        .store
        .enqueue(RunRequest { schedule_id: Some("daily".into()), config: None, display_name: None, time_zone: None })
        .await
        .unwrap();
    let stop = CancellationToken::new();
    service.try_desktop_standby(&stop).await.unwrap();
    service.try_desktop_standby(&stop).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.runs[0].id, manual.id);
    assert_eq!(snapshot.runs[0].trigger, "manual");
    assert!(utc(&snapshot.schedules[0].next_run_at) > Utc::now());
}

#[tokio::test]
async fn desktop_standby_respects_the_worker_lock_and_queued_cancellation() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let active = service.store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    let lock = std::fs::File::create(service.store.directory.join("worker.lock")).unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    assert_eq!(service.store.claim(false).await.unwrap().unwrap().run.id, active.id);
    let queued = service.store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    let stop = CancellationToken::new();
    service.try_desktop_standby(&stop).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert!(snapshot.heartbeat.is_none());
    assert_eq!(snapshot.queued_run_ids, [queued.id.as_str()]);
    assert!(snapshot.runs.iter().all(|run| run.status == "running"));
    assert!(service.store.cancel(queued.id.clone()).await.unwrap());
    service.store.mark_deleting(vec![queued.id.clone()]).await.unwrap();
    drop(lock);
    service.try_desktop_standby(&stop).await.unwrap();
    let snapshot = service.store.snapshot().await.unwrap();
    assert!(snapshot.queued_run_ids.is_empty());
    assert_eq!(snapshot.runs.iter().find(|r| r.id == queued.id).unwrap().status, "cancelled");
    assert_eq!(snapshot.runs.iter().find(|r| r.id == active.id).unwrap().status, "failed");
    service.store.remove_run(queued.id).await.unwrap();
    assert_eq!(service.store.snapshot().await.unwrap().runs.len(), 1);
}

#[tokio::test]
async fn worker_waits_for_security_migration_and_resumes_without_restarting() {
    let directory = tempfile::tempdir().unwrap();
    let legacy_path = directory.path().join("connections.json");
    std::fs::write(&legacy_path, "[]").unwrap();
    let storage = crate::persistence::test_storage::open_unmigrated(&directory.path().join("dbx.db")).await.unwrap();
    let service = BackupService::new(Arc::new(crate::connection::AppState::new(storage)), directory.path(), None);
    let queued = service.store.enqueue(request(schedule(directory.path()).config)).await.unwrap();
    assert!(!service.state.storage.inspect_data_migration().await.unwrap().is_ready());
    let stop = CancellationToken::new();
    service.try_desktop_standby(&stop).await.unwrap();
    assert_eq!(service.store.snapshot().await.unwrap().queued_run_ids, [queued.id.as_str()]);
    let worker = service.start(stop.clone());

    tokio::time::sleep(Duration::from_millis(2200)).await;
    let waiting = service.store.snapshot().await.unwrap();
    assert!(waiting.heartbeat.is_none());
    assert_eq!(waiting.runs[0].id, queued.id);
    assert_eq!(waiting.runs[0].status, queued.status);
    assert_eq!(std::fs::read_to_string(&legacy_path).unwrap(), "[]");
    assert!(!directory.path().join("connections.json.bak").exists());

    service.state.storage.start_data_migration().await.unwrap();
    let resumed = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snapshot = service.store.snapshot().await.unwrap();
            if snapshot.heartbeat.is_some() && snapshot.runs[0].status == "failed" {
                break snapshot;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), worker).await.unwrap().unwrap();
    let resumed = resumed.unwrap();
    assert_eq!(resumed.runs[0].id, queued.id);
    assert!(resumed.runs[0].error.is_some());
    assert!(!legacy_path.exists());
    assert!(directory.path().join("connections.json.bak").exists());
}

#[tokio::test]
async fn stopped_or_drained_startup_does_not_consume_existing_jobs() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let queued = service.store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    for draining in [false, true] {
        let stop = CancellationToken::new();
        let drain = CancellationToken::new();
        if draining {
            drain.cancel();
        } else {
            stop.cancel();
        }
        tokio::time::timeout(Duration::from_secs(5), service.start_with_drain(stop, drain)).await.unwrap().unwrap();
        let snapshot = service.store.snapshot().await.unwrap();
        assert!(snapshot.heartbeat.is_none());
        assert_eq!(snapshot.runs.len(), 1);
        assert_eq!(snapshot.runs[0].id, queued.id);
        assert_eq!(snapshot.runs[0].status, queued.status);
    }
    assert_eq!(service.store.claim(false).await.unwrap().unwrap().run.id, queued.id);
}

#[tokio::test]
async fn upgrade_reopen_recovers_interrupted_work_without_losing_queued_jobs_or_disabled_schedules() {
    let dir = tempfile::tempdir().unwrap();
    let store = BackupStore::new(dir.path());
    let mut disabled = schedule(dir.path());
    disabled.enabled = false;
    store.save_schedule(disabled).await.unwrap();
    let interrupted = store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    assert_eq!(store.claim(false).await.unwrap().unwrap().run.id, interrupted.id);
    let queued = store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    let cancelled = store.enqueue(request(schedule(dir.path()).config)).await.unwrap();
    store.cancel(cancelled.id.clone()).await.unwrap();
    drop(store);

    let reopened = BackupStore::new(dir.path());
    reopened.recover().await.unwrap();
    reopened.recover().await.unwrap();
    let snapshot = reopened.snapshot().await.unwrap();
    assert!(!snapshot.schedules[0].enabled);
    assert_eq!(snapshot.runs.len(), 3);
    assert_eq!(snapshot.runs.iter().find(|run| run.id == interrupted.id).unwrap().status, "failed");
    assert_eq!(snapshot.runs.iter().find(|run| run.id == cancelled.id).unwrap().status, "cancelled");
    assert_eq!(reopened.claim(false).await.unwrap().unwrap().run.id, queued.id);
    assert!(reopened.claim(false).await.unwrap().is_none());
}

#[test]
#[ignore = "requires a disposable MySQL endpoint configured by DBX_LIVE_SQL_FILE_MYSQL_* variables"]
fn live_mysql_worker_exports_saved_connection_and_applies_retention() {
    live_backup_runtime().block_on(live_mysql_worker_scenario());
}

async fn live_mysql_worker_scenario() {
    use crate::{models::connection::ConnectionConfig, query::execute_sql_statement};
    use futures::FutureExt;
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let config: ConnectionConfig = serde_json::from_value(json!({
        "id":"mysql", "name":"Worker test", "db_type":"mysql", "save_password":true,
        "host":std::env::var("DBX_LIVE_SQL_FILE_MYSQL_HOST").unwrap(),
        "port":std::env::var("DBX_LIVE_SQL_FILE_MYSQL_PORT").ok().and_then(|p| p.parse::<u16>().ok()).unwrap_or(3306),
        "username":std::env::var("DBX_LIVE_SQL_FILE_MYSQL_USER").unwrap(),
        "password":std::env::var("DBX_LIVE_SQL_FILE_MYSQL_PASSWORD").unwrap(),
        "database":null, "connect_timeout_secs":10, "query_timeout_secs":30
    }))
    .unwrap();
    service.state.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();
    service.state.configs.write().await.insert(config.id.clone(), config);
    let database = format!("dbx_worker_{}", uuid::Uuid::new_v4().simple());
    execute_sql_statement(&service.state, "mysql", "", &format!("CREATE DATABASE `{database}`"), None, None)
        .await
        .unwrap();
    let stop = CancellationToken::new();
    let worker = service.start(stop.clone());
    let outcome = std::panic::AssertUnwindSafe(async {
        execute_sql_statement(
            &service.state,
            "mysql",
            &database,
            "CREATE TABLE chosen (id INT PRIMARY KEY, value TEXT)",
            None,
            None,
        )
        .await?;
        execute_sql_statement(
            &service.state,
            "mysql",
            &database,
            "INSERT INTO chosen VALUES (101, 'background-worker-sentinel')",
            None,
            None,
        )
        .await?;
        execute_sql_statement(&service.state, "mysql", &database, "CREATE TABLE skipped (id INT)", None, None).await?;
        let mut plan = schedule(dir.path());
        plan.enabled = false;
        plan.retention_count = 1;
        plan.config.databases = vec![database.clone()];
        plan.config.output_compression = "gzip".into();
        plan.config.table_filter_mode = "include".into();
        plan.config.table_patterns = vec!["chosen".into()];
        service.command(BackupCommand::Save { schedule: plan }).await?;
        let mut previous: Option<std::path::PathBuf> = None;
        for _ in 0..2 {
            let run = service
                .store
                .enqueue(RunRequest {
                    schedule_id: Some("daily".into()),
                    config: None,
                    display_name: None,
                    time_zone: None,
                })
                .await?;
            let completed = tokio::time::timeout(Duration::from_secs(60), async {
                loop {
                    let snapshot = service.store.snapshot().await.unwrap();
                    let current = snapshot.runs.iter().find(|r| r.id == run.id).unwrap();
                    if current.status != "running" {
                        break current.clone();
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .map_err(|_| "Backup timed out")?;
            assert_eq!(completed.status, "success", "{:?}", completed.error);
            assert_eq!(completed.files.len(), 1);
            let path = std::path::PathBuf::from(&completed.files[0].file_path);
            let mut sql = String::new();
            flate2::read::GzDecoder::new(std::fs::File::open(&path).unwrap()).read_to_string(&mut sql).unwrap();
            assert!(sql.contains("background-worker-sentinel"));
            assert!(!sql.contains("CREATE TABLE `skipped`"));
            if let Some(previous) = previous {
                tokio::time::timeout(Duration::from_secs(5), async {
                    while std::path::Path::new(&previous).exists() {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                })
                .await
                .map_err(|_| "Retention did not remove the old file")?;
                let previous_directory = previous.parent().unwrap();
                assert_ne!(previous_directory, path.parent().unwrap());
                assert!(!previous_directory.exists(), "Retention left the old run directory behind");
                assert!(dir.path().is_dir());
            }
            previous = Some(path);
        }
        assert_eq!(service.store.snapshot().await?.runs.len(), 1);
        let mut empty_scope = schedule(dir.path()).config;
        empty_scope.databases = vec![database.clone()];
        empty_scope.table_filter_mode = "include".into();
        empty_scope.table_patterns = vec!["missing_table".into()];
        let run = service.store.enqueue(request(empty_scope)).await?;
        let completed = tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                let snapshot = service.store.snapshot().await.unwrap();
                let current = snapshot.runs.iter().find(|r| r.id == run.id).unwrap();
                if current.status != "running" {
                    break current.clone();
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .map_err(|_| "Empty-scope backup timed out")?;
        assert_eq!(completed.status, "failed");
        assert!(completed.error.as_deref().unwrap().contains("No tables matched"));
        assert!(completed.files.is_empty());
        assert!(previous.unwrap().exists());
        execute_sql_statement(
            &service.state,
            "mysql",
            &database,
            "CREATE TABLE `odd*,name.with.dot` (id INT PRIMARY KEY, value TEXT)",
            None,
            None,
        )
        .await?;
        execute_sql_statement(
            &service.state,
            "mysql",
            &database,
            "INSERT INTO `odd*,name.with.dot` VALUES (17, 'mysql-exact-scope-sentinel')",
            None,
            None,
        )
        .await?;
        let mut exact = plan_with_id(dir.path(), "mysql-exact");
        exact.config.connection_id = "mysql".into();
        exact.config.databases = vec![database.clone()];
        exact.config.table_filter_mode = "selected".into();
        exact.config.selected_tables = vec![BackupTableTarget {
            database: database.clone(),
            schema: database.clone(),
            table: "odd*,name.with.dot".into(),
        }];
        service.command(BackupCommand::Save { schedule: exact }).await?;
        let exact_run = enqueue_and_run(&service, "mysql-exact").await;
        assert_eq!(exact_run.status, "success", "{:?}", exact_run.error);
        assert_eq!(exact_run.files.len(), 1);
        let exact_sql = read_backup(&exact_run.files[0].file_path, false);
        assert!(exact_sql.contains("mysql-exact-scope-sentinel"));
        assert!(exact_sql.contains("odd*,name.with.dot"));
        assert!(!exact_sql.contains("CREATE TABLE `chosen`"));
        assert!(!exact_sql.contains("CREATE TABLE `skipped`"));
        Ok::<_, String>(())
    })
    .catch_unwind()
    .await;
    stop.cancel();
    worker.await.unwrap();
    let cleanup =
        execute_sql_statement(&service.state, "mysql", "", &format!("DROP DATABASE `{database}`"), None, None).await;
    service.state.shutdown(Duration::from_secs(3)).await;
    cleanup.unwrap();
    outcome.unwrap().unwrap();
}

/// Runs a live scenario on a runtime configured like the processes that drive
/// backups. The export path nests very large async futures, so it needs the same
/// roomy worker stack the desktop runtime sets; on tokio's default stack the
/// process aborts with `fatal runtime error: stack overflow` instead of
/// reporting a failed assertion.
fn live_backup_runtime() -> tokio::runtime::Runtime {
    super::worker_runtime().unwrap()
}

fn live_postgres_config(id: &str, database: &str) -> crate::models::connection::ConnectionConfig {
    serde_json::from_value(json!({
        "id": id, "name": id, "db_type": "postgres", "save_password": true,
        "host": std::env::var("DBX_LIVE_SQL_FILE_POSTGRES_HOST").unwrap(),
        "port": std::env::var("DBX_LIVE_SQL_FILE_POSTGRES_PORT").ok().and_then(|p| p.parse::<u16>().ok()).unwrap_or(5432),
        "username": std::env::var("DBX_LIVE_SQL_FILE_POSTGRES_USER").unwrap(),
        "password": std::env::var("DBX_LIVE_SQL_FILE_POSTGRES_PASSWORD").unwrap(),
        "database": database, "connect_timeout_secs": 10, "query_timeout_secs": 30
    }))
    .unwrap()
}

async fn await_run(service: &BackupService, run_id: &str) -> BackupRun {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let snapshot = service.store.snapshot().await.unwrap();
            let current = snapshot.runs.iter().find(|r| r.id == run_id).unwrap().clone();
            if current.status != "running" && current.status != "queued" {
                break current;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("backup run did not finish within 60s")
}

async fn enqueue_and_run(service: &BackupService, schedule_id: &str) -> BackupRun {
    let run = service
        .store
        .enqueue(RunRequest {
            schedule_id: Some(schedule_id.into()),
            config: None,
            display_name: None,
            time_zone: None,
        })
        .await
        .unwrap();
    await_run(service, &run.id).await
}

fn plan_with_id(dir: &std::path::Path, id: &str) -> BackupSchedule {
    let mut plan = schedule(dir);
    plan.id = id.to_string();
    plan.enabled = false;
    plan
}

fn read_backup(path: &str, gzip: bool) -> String {
    let file = std::fs::File::open(path).unwrap();
    if !gzip {
        return std::fs::read_to_string(path).unwrap();
    }
    use std::io::Read;
    let mut sql = String::new();
    flate2::read::GzDecoder::new(file).read_to_string(&mut sql).unwrap();
    sql
}

#[test]
#[ignore = "requires a disposable PostgreSQL endpoint configured by DBX_LIVE_SQL_FILE_POSTGRES_* variables"]
fn live_postgres_worker_exports_selected_tables_across_schemas() {
    use crate::query::execute_sql_statement;
    live_backup_runtime().block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let service = service(dir.path(), None).await;
        let stop = CancellationToken::new();
        let admin_id = "postgres-admin";
        let admin = live_postgres_config(admin_id, "postgres");
        service.state.storage.save_connections(std::slice::from_ref(&admin)).await.unwrap();
        service.state.configs.write().await.insert(admin.id.clone(), admin);
        let database = format!("dbx_pg_backup_{}", uuid::Uuid::new_v4().simple());
        eprintln!("Backup source test database: {database}");
        execute_sql_statement(
            &service.state,
            admin_id,
            "postgres",
            &format!("CREATE DATABASE \"{database}\""),
            None,
            None,
        )
        .await
        .unwrap();
        let config = live_postgres_config("postgres", &database);
        service.state.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();
        service.state.configs.write().await.insert(config.id.clone(), config);

        for statement in [
            "CREATE SCHEMA app",
            "CREATE SCHEMA audit",
            "CREATE TABLE public.accounts (id integer PRIMARY KEY, name text NOT NULL)",
            "CREATE TABLE app.orders (id integer PRIMARY KEY, total numeric(12,2) NOT NULL)",
            "CREATE TABLE app.\"MixedCase\" (id integer PRIMARY KEY)",
            "CREATE VIEW app.big_orders AS SELECT id, total FROM app.orders WHERE total > 100",
            "CREATE TABLE audit.events (id integer PRIMARY KEY, note text)",
            "INSERT INTO public.accounts VALUES (1, 'Alice')",
            "INSERT INTO app.orders VALUES (7, 42.50), (8, 420.00)",
            "INSERT INTO app.\"MixedCase\" VALUES (1)",
            "INSERT INTO audit.events VALUES (9, 'sentinel-event')",
        ] {
            execute_sql_statement(&service.state, "postgres", &database, statement, None, None).await.unwrap();
        }

        // #17128: a desktop one-shot export still runs when the child never takes the lock.
        let mut one_shot = schedule(dir.path()).config;
        one_shot.connection_id = "postgres".into();
        one_shot.databases = vec![database.clone()];
        let queued = service.store.enqueue(request(one_shot)).await.unwrap();
        service.try_desktop_standby(&stop).await.unwrap();
        let exported = await_run(&service, &queued.id).await;
        assert_eq!(exported.status, "success", "{:?}", exported.error);
        assert_eq!(exported.progress_percent, 100.0);
        let audit = exported.files.iter().find(|file| file.schema == "audit").unwrap();
        assert!(read_backup(&audit.file_path, false).contains("sentinel-event"));

        // #14039: a schedule can become due without any manual jobs to wake up the desktop.
        let mut daily = schedule(dir.path());
        daily.config.connection_id = "postgres".into();
        daily.config.databases = vec![database.clone()];
        daily.next_run_at = (Utc::now() - chrono::Duration::minutes(1)).to_rfc3339();
        service.store.migrate(Migration { schedules: vec![daily], runs: vec![] }).await.unwrap();
        service.try_desktop_standby(&stop).await.unwrap();
        let snapshot = service.store.snapshot().await.unwrap();
        let scheduled = snapshot.runs.iter().find(|r| r.trigger == "scheduled").unwrap();
        assert_eq!(scheduled.status, "success", "{:?}", scheduled.error);
        let audit = scheduled.files.iter().find(|file| file.schema == "audit").unwrap();
        assert!(read_backup(&audit.file_path, false).contains("sentinel-event"));
        assert!(utc(&snapshot.schedules[0].next_run_at) > Utc::now());

        let worker = service.start(stop.clone());
        // Table scope: only `app.orders` (schema-qualified pattern) and the
        // case-sensitive `MixedCase` name, which pg resolves case-sensitively.
        let mut plan = plan_with_id(dir.path(), "scope");
        plan.retention_count = 2;
        plan.config.connection_id = "postgres".into();
        plan.config.databases = vec![database.clone()];
        plan.config.drop_table_if_exists = true;
        plan.config.output_compression = "gzip".into();
        plan.config.table_filter_mode = "include".into();
        plan.config.table_patterns = vec!["app.orders".into(), "MixedCase".into()];
        service.command(BackupCommand::Save { schedule: plan }).await.unwrap();

        let completed = enqueue_and_run(&service, "scope").await;
        assert_eq!(completed.status, "success", "{:?}", completed.error);
        assert_eq!(
            completed.files.len(),
            1,
            "{:?}",
            completed.files.iter().map(|f| &f.display_name).collect::<Vec<_>>()
        );
        let sql = read_backup(&completed.files[0].file_path, true);
        let schema_ddl = r#"CREATE SCHEMA IF NOT EXISTS "app";"#;
        assert_eq!(sql.matches(schema_ddl).count(), 1, "{sql}");
        assert!(sql.find(schema_ddl).unwrap() < sql.find("DROP TABLE IF EXISTS").unwrap(), "{sql}");
        assert!(sql.contains("CREATE TABLE \"app\".\"orders\""), "{sql}");
        assert!(sql.contains("\"MixedCase\""), "{sql}");
        assert!(sql.contains("420.00"), "{sql}");
        assert!(!sql.contains("accounts"), "{sql}");
        assert!(!sql.contains("events"), "{sql}");
        // A view inside the same schema is not part of a table-name scope.
        assert!(!sql.contains("big_orders"), "{sql}");

        execute_sql_statement(
            &service.state,
            "postgres",
            &database,
            "CREATE TABLE app.\"odd*,name.with.dot\" (id integer PRIMARY KEY, note text)",
            None,
            None,
        )
        .await
        .unwrap();
        execute_sql_statement(
            &service.state,
            "postgres",
            &database,
            "CREATE TABLE audit.\"odd*,name.with.dot\" (id integer PRIMARY KEY, note text)",
            None,
            None,
        )
        .await
        .unwrap();
        execute_sql_statement(
            &service.state,
            "postgres",
            &database,
            "INSERT INTO app.\"odd*,name.with.dot\" VALUES (17, 'exact-scope-sentinel')",
            None,
            None,
        )
        .await
        .unwrap();
        let mut exact = plan_with_id(dir.path(), "exact");
        exact.config.connection_id = "postgres".into();
        exact.config.databases = vec![database.clone()];
        exact.config.table_filter_mode = "selected".into();
        exact.config.selected_tables = vec![BackupTableTarget {
            database: database.clone(),
            schema: "app".into(),
            table: "odd*,name.with.dot".into(),
        }];
        service.command(BackupCommand::Save { schedule: exact.clone() }).await.unwrap();
        let exact_run = enqueue_and_run(&service, "exact").await;
        assert_eq!(exact_run.status, "success", "{:?}", exact_run.error);
        assert_eq!(exact_run.files.len(), 1);
        assert_eq!(exact_run.files[0].schema, "app");
        let exact_sql = read_backup(&exact_run.files[0].file_path, false);
        assert!(exact_sql.contains("odd*,name.with.dot"));
        assert!(exact_sql.contains("exact-scope-sentinel"));
        assert!(!exact_sql.contains("orders"));
        assert!(!exact_sql.contains("accounts"));
        assert!(!exact_sql.contains("audit"));
        // Replay the real exported SQL into another disposable database.
        let restore_database = format!("dbx_pg_backup_restore_{}", uuid::Uuid::new_v4().simple());
        eprintln!("Backup replay test database: {restore_database}");
        execute_sql_statement(
            &service.state,
            admin_id,
            "postgres",
            &format!("CREATE DATABASE \"{restore_database}\""),
            None,
            None,
        )
        .await
        .unwrap();
        let restore_config = live_postgres_config("postgres-restore", &restore_database);
        service.state.storage.save_connections(std::slice::from_ref(&restore_config)).await.unwrap();
        service.state.configs.write().await.insert(restore_config.id.clone(), restore_config);
        // Selected-table dumps retain their source schema. Prepare the matching
        // namespace, as a restore into an existing application database does.
        let statements = crate::sql::split_sql_statements_for_database(
            &exact_sql,
            crate::models::connection::DatabaseType::Postgres,
        );
        assert!(statements[0].contains(schema_ddl), "{exact_sql}");
        execute_sql_statement(&service.state, "postgres-restore", &restore_database, &statements[0], None, None)
            .await
            .unwrap();
        for statement in statements {
            execute_sql_statement(&service.state, "postgres-restore", &restore_database, &statement, None, None)
                .await
                .unwrap();
        }
        let restored = execute_sql_statement(
            &service.state,
            "postgres-restore",
            &restore_database,
            "SELECT id, note FROM app.\"odd*,name.with.dot\"",
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(restored.rows, vec![vec![json!(17), json!("exact-scope-sentinel")]]);
        let absent = execute_sql_statement(
            &service.state,
            "postgres-restore",
            &restore_database,
            "SELECT to_regclass('app.orders'), to_regclass('public.accounts')",
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(absent.rows, vec![vec![serde_json::Value::Null, serde_json::Value::Null]]);
        execute_sql_statement(
            &service.state,
            admin_id,
            "postgres",
            &format!("DROP DATABASE \"{restore_database}\" WITH (FORCE)"),
            None,
            None,
        )
        .await
        .unwrap();

        exact.id = "exact-missing".into();
        exact.config.selected_tables.push(BackupTableTarget {
            database: database.clone(),
            schema: "missing_schema".into(),
            table: "not_there".into(),
        });
        service.command(BackupCommand::Save { schedule: exact }).await.unwrap();
        let missing_run = enqueue_and_run(&service, "exact-missing").await;
        assert_eq!(missing_run.status, "failed");
        assert!(missing_run.error.as_deref().unwrap().contains("unavailable"));
        assert!(missing_run.files.is_empty());

        // Patterns are case-sensitive on PostgreSQL, and a scope that matches
        // nothing must fail without leaving a partial file behind.
        let mut empty = plan_with_id(dir.path(), "empty");
        empty.config.connection_id = "postgres".into();
        empty.config.databases = vec![database.clone()];
        empty.config.output_compression = "gzip".into();
        empty.config.table_filter_mode = "include".into();
        empty.config.table_patterns = vec!["mixedcase".into()];
        service.command(BackupCommand::Save { schedule: empty }).await.unwrap();
        let cancelled = enqueue_and_run(&service, "empty").await;
        assert_eq!(cancelled.status, "failed");
        assert!(cancelled.error.as_deref().unwrap().contains("No tables matched"), "{:?}", cancelled.error);
        assert!(cancelled.files.is_empty());

        // Every schema of the database is exported when no table scope is set.
        let mut full = plan_with_id(dir.path(), "full");
        full.config.connection_id = "postgres".into();
        full.config.databases = vec![database.clone()];
        full.config.output_compression = "gzip".into();
        service.command(BackupCommand::Save { schedule: full }).await.unwrap();
        let full_run = enqueue_and_run(&service, "full").await;
        assert_eq!(full_run.status, "success", "{:?}", full_run.error);
        assert_eq!(full_run.files.len(), 3, "{:?}", full_run.files.iter().map(|f| &f.display_name).collect::<Vec<_>>());
        let bodies =
            full_run.files.iter().map(|f| (f.schema.clone(), read_backup(&f.file_path, true))).collect::<Vec<_>>();
        let app = bodies.iter().find(|(schema, _)| schema == "app").unwrap();
        assert!(app.1.contains("CREATE TABLE \"app\".\"MixedCase\""));
        assert!(app.1.contains("big_orders"), "views belong to the schema-wide export");
        let audit = bodies.iter().find(|(schema, _)| schema == "audit").unwrap();
        assert!(audit.1.contains("sentinel-event"));
        assert!(!audit.1.contains("orders"));
        let public = bodies.iter().find(|(schema, _)| schema == "public").unwrap();
        assert!(public.1.contains("accounts"));

        stop.cancel();
        worker.await.unwrap();
        let cleanup = execute_sql_statement(
            &service.state,
            admin_id,
            "postgres",
            &format!("DROP DATABASE \"{database}\" WITH (FORCE)"),
            None,
            None,
        )
        .await;
        service.state.shutdown(Duration::from_secs(3)).await;
        cleanup.unwrap();
    });
}

#[test]
#[ignore = "requires a disposable PostgreSQL endpoint configured by DBX_LIVE_SQL_FILE_POSTGRES_* variables"]
fn live_postgres_worker_backs_up_accessible_schemas() {
    live_backup_runtime().block_on(live_restricted_schema_backup("DBX_LIVE_SQL_FILE_POSTGRES", "postgres"));
}

#[test]
#[ignore = "requires a disposable openGauss endpoint configured by DBX_LIVE_BACKUP_OPENGAUSS_* variables"]
fn live_opengauss_worker_backs_up_accessible_schemas() {
    live_backup_runtime().block_on(live_restricted_schema_backup("DBX_LIVE_BACKUP_OPENGAUSS", "opengauss"));
}

#[test]
#[ignore = "requires a restricted openGauss account configured by DBX_LIVE_BACKUP_OPENGAUSS_* variables; read-only"]
fn live_opengauss_backup_schema_discovery_uses_effective_privileges() {
    use crate::database_export::{begin_database_backup_snapshot_core, list_database_backup_schemas_core};
    use crate::query::{execute_sql_statement, rollback_manual_transaction};
    live_backup_runtime().block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let service = service(dir.path(), None).await;
        let prefix = "DBX_LIVE_BACKUP_OPENGAUSS";
        let database = std::env::var(format!("{prefix}_DATABASE")).unwrap_or_else(|_| "postgres".into());
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "restricted-schema-discovery", "name": "restricted-schema-discovery", "db_type": "opengauss",
            "host": std::env::var(format!("{prefix}_HOST")).unwrap(),
            "port": std::env::var(format!("{prefix}_PORT")).unwrap().parse::<u16>().unwrap(),
            "username": std::env::var(format!("{prefix}_USER")).unwrap(),
            "password": std::env::var(format!("{prefix}_PASSWORD")).unwrap(),
            "database": database, "connect_timeout_secs": 10, "query_timeout_secs": 30
        }))
        .unwrap();
        service.state.configs.write().await.insert(config.id.clone(), config.clone());
        let rows = execute_sql_statement(
            &service.state,
            &config.id,
            &database,
            "SELECT n.nspname, pg_catalog.has_schema_privilege(n.oid, 'USAGE') FROM pg_catalog.pg_namespace n \
             WHERE n.nspname NOT IN ('information_schema', 'pg_catalog', 'pg_toast') \
             AND n.nspname NOT LIKE 'pg_toast_temp_%' AND n.nspname NOT LIKE 'pg_temp_%' ORDER BY n.nspname",
            None,
            None,
        )
        .await
        .unwrap()
        .rows;
        assert!(rows.iter().any(|r| r[1].as_bool() == Some(false)), "fixture needs an inaccessible schema");
        let expected = rows
            .into_iter()
            .filter(|r| r[1].as_bool() == Some(true))
            .map(|r| r[0].as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        let discovered = list_database_backup_schemas_core(&service.state, &config.id, &database).await.unwrap();
        let snapshot = begin_database_backup_snapshot_core(&service.state, &config.id, &database).await.unwrap();
        rollback_manual_transaction(&service.state, &snapshot.session_id).await.unwrap();
        service.state.shutdown(Duration::from_secs(3)).await;
        assert_eq!(discovered, expected);
        assert_eq!(snapshot.schemas, expected);
    });
}

/// Issue #14272: database CONNECT does not imply USAGE on every schema.
/// Exercise the real worker, including discovery before the snapshot, with
/// both an owned business schema and a non-owned schema accessible by a grant.
async fn live_restricted_schema_backup(prefix: &str, db_type: &str) {
    use crate::database_export::begin_database_backup_snapshot_core;
    use crate::query::{execute_sql_statement, rollback_manual_transaction};
    use futures::FutureExt;

    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path(), None).await;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let database = format!("dbx14272_{}", &suffix[..12]);
    let role = format!("dbx14272_{}", &suffix[12..24]);
    let password = format!("Dbx!14272_{suffix}");
    let admin: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
        "id": "backup-admin", "name": "backup-admin", "db_type": db_type,
        "host": std::env::var(format!("{prefix}_HOST")).unwrap(),
        "port": std::env::var(format!("{prefix}_PORT")).unwrap().parse::<u16>().unwrap(),
        "username": std::env::var(format!("{prefix}_USER")).unwrap(),
        "password": std::env::var(format!("{prefix}_PASSWORD")).unwrap_or_default(),
        "database": "postgres", "save_password": true, "connect_timeout_secs": 10, "query_timeout_secs": 30
    }))
    .unwrap();
    service.state.configs.write().await.insert(admin.id.clone(), admin.clone());
    let stop = CancellationToken::new();
    let worker = service.start(stop.clone());
    let outcome = std::panic::AssertUnwindSafe(async {
        execute_sql_statement(
            &service.state,
            &admin.id,
            "postgres",
            &format!("CREATE DATABASE {database}"),
            None,
            None,
        )
        .await
        .unwrap();
        execute_sql_statement(
            &service.state,
            &admin.id,
            "postgres",
            &format!("CREATE ROLE {role} LOGIN PASSWORD '{password}'"),
            None,
            None,
        )
        .await
        .unwrap();
        for sql in [
            "CREATE SCHEMA coverage".to_string(),
            "CREATE TABLE coverage.proc_coverage (id integer PRIMARY KEY)".to_string(),
            "INSERT INTO coverage.proc_coverage VALUES (14272)".to_string(),
            "REVOKE ALL ON SCHEMA coverage FROM PUBLIC".to_string(),
            format!("CREATE SCHEMA business AUTHORIZATION {role}"),
            "CREATE TABLE business.records (id integer PRIMARY KEY, payload text)".to_string(),
            format!("ALTER TABLE business.records OWNER TO {role}"),
            "INSERT INTO business.records VALUES (1, 'business-sentinel')".to_string(),
            "CREATE VIEW business.record_view AS SELECT * FROM business.records".to_string(),
            format!("ALTER VIEW business.record_view OWNER TO {role}"),
            "CREATE SCHEMA shared".to_string(),
            "CREATE TABLE shared.records (id integer PRIMARY KEY, payload text)".to_string(),
            "INSERT INTO shared.records VALUES (2, 'shared-sentinel')".to_string(),
            format!("GRANT USAGE ON SCHEMA shared TO {role}"),
            format!("GRANT SELECT ON shared.records TO {role}"),
        ] {
            execute_sql_statement(&service.state, &admin.id, &database, &sql, None, None).await.unwrap();
        }
        let mut config = admin.clone();
        config.id = "restricted-backup".into();
        config.database = Some(database.clone());
        config.username = role.clone();
        config.password = password;
        service.state.storage.save_connections(std::slice::from_ref(&config)).await.unwrap();
        service.state.configs.write().await.insert(config.id.clone(), config.clone());

        // Catalog visibility must not be mistaken for schema access.
        let snapshot = begin_database_backup_snapshot_core(&service.state, &config.id, &database).await.unwrap();
        let schemas = snapshot.schemas.clone();
        rollback_manual_transaction(&service.state, &snapshot.session_id).await.unwrap();
        assert!(schemas.iter().any(|s| s == "business"), "{schemas:?}");
        assert!(schemas.iter().any(|s| s == "shared"), "{schemas:?}");
        let admin_snapshot = begin_database_backup_snapshot_core(&service.state, &admin.id, &database).await.unwrap();
        let admin_schemas = admin_snapshot.schemas.clone();
        rollback_manual_transaction(&service.state, &admin_snapshot.session_id).await.unwrap();
        assert!(admin_schemas.iter().any(|s| s == "coverage"));

        for mode in ["all", "include", "exclude", "selected"] {
            let mut plan = schedule(dir.path()).config;
            plan.connection_id = config.id.clone();
            plan.databases = vec![database.clone()];
            plan.table_filter_mode = mode.into();
            plan.table_patterns = match mode {
                "include" => vec!["business.records".into(), "shared.records".into()],
                "exclude" => vec!["*.record_view".into()],
                _ => Vec::new(),
            };
            if mode == "selected" {
                plan.selected_tables = ["business", "shared"]
                    .into_iter()
                    .map(|schema| BackupTableTarget {
                        database: database.clone(),
                        schema: schema.into(),
                        table: "records".into(),
                    })
                    .collect();
            }
            let run = service.store.enqueue(request(plan)).await.unwrap();
            let completed = await_run(&service, &run.id).await;
            assert_eq!(completed.status, "success", "mode={mode}: {:?}", completed.error);
            assert!(!schemas.iter().any(|s| s == "coverage"), "{schemas:?}");
            assert!(!completed.files.iter().any(|f| f.schema == "coverage"));
            for (schema, sentinel) in [("business", "business-sentinel"), ("shared", "shared-sentinel")] {
                let file = completed.files.iter().find(|f| f.schema == schema).unwrap();
                let sql = read_backup(&file.file_path, false);
                assert!(sql.contains("CREATE TABLE"), "{sql}");
                assert!(sql.contains(sentinel), "{sql}");
                if mode == "all" && schema == "business" {
                    assert!(sql.contains("CREATE VIEW") || sql.contains("CREATE OR REPLACE VIEW"), "{sql}");
                }
            }
        }

        // Permissions on objects within an accessible schema still fail the
        // backup; do not turn an incomplete dump into a successful run.
        execute_sql_statement(
            &service.state,
            &admin.id,
            &database,
            &format!("REVOKE SELECT ON shared.records FROM {role}"),
            None,
            None,
        )
        .await
        .unwrap();
        let mut plan = schedule(dir.path()).config;
        plan.connection_id = config.id;
        plan.databases = vec![database.clone()];
        let run = service.store.enqueue(request(plan)).await.unwrap();
        let failed = await_run(&service, &run.id).await;
        assert_eq!(failed.status, "failed");
        assert!(failed.error.as_deref().unwrap_or_default().contains("permission denied"), "{:?}", failed.error);
    })
    .catch_unwind()
    .await;
    stop.cancel();
    worker.await.unwrap();
    // Closing the worker's pools permits DROP DATABASE on openGauss too,
    // without PostgreSQL's newer WITH (FORCE) syntax.
    service.state.close_database_pool("restricted-backup", Some(&database)).await.unwrap();
    service.state.close_database_pool(&admin.id, Some(&database)).await.unwrap();
    let cleanup_database = execute_sql_statement(
        &service.state,
        &admin.id,
        "postgres",
        &format!("DROP DATABASE IF EXISTS {database}"),
        None,
        None,
    )
    .await;
    let cleanup_role = execute_sql_statement(
        &service.state,
        &admin.id,
        "postgres",
        &format!("DROP ROLE IF EXISTS {role}"),
        None,
        None,
    )
    .await;
    service.state.shutdown(Duration::from_secs(3)).await;
    cleanup_database.unwrap();
    cleanup_role.unwrap();
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

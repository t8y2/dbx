use dbx_sql_schema::native_jobs::{
    native_job_catalog_queries, native_job_definition_queries, native_job_list_queries, NativeJobCatalogDialect,
    NativeJobCatalogPart,
};
use dbx_types::native_jobs::{NativeJobKind, NativeJobRef, NativeJobScope};

fn scheduler(owner: &str, name: &str) -> NativeJobRef {
    NativeJobRef::Scheduler {
        scope: NativeJobScope {
            connection_id: "connection".to_string(),
            database: "database".to_string(),
            context_id: "backend-context".to_string(),
        },
        owner: owner.to_string(),
        name: name.to_string(),
    }
}

#[test]
fn dm_legacy_definition_is_an_independent_exact_id_partition() {
    let target = NativeJobRef::Legacy {
        scope: scheduler("Owner", "Job").scope().clone(),
        job_id: "900719925474099312345".into(),
    };
    let native = native_job_definition_queries(NativeJobCatalogDialect::Dameng, &target).unwrap();
    assert_eq!(native[0].source, "SYSJOB.SYSJOBS");
    assert!(native[0].sql.contains("J.SYS_FLAG = 2"));
    let legacy =
        native_job_catalog_queries(NativeJobCatalogDialect::Dameng, &target, NativeJobCatalogPart::NativeAttributes)
            .unwrap();
    assert_eq!(legacy.len(), 2);
    assert_eq!(legacy[0].source, "SYSJOB.DBA_JOBS");
    assert_eq!(legacy[1].source, "SYSJOB.USER_JOBS");
    for query in legacy {
        assert_eq!(
            query.sql,
            format!(
                "SELECT J.*, CAST(J.JOB AS VARCHAR(40)) AS DBX_JOB_ID FROM {} J WHERE J.JOB = 900719925474099312345",
                query.source
            )
        );
        assert_eq!(query.limit, 1);
        assert!(!query.sql.contains("JOIN"));
        assert!(!query.sql.contains("TO_TIMESTAMP"));
    }
    let native_target =
        NativeJobRef::DamengNative { scope: target.scope().clone(), job_id: "41".into(), name: "Job".into() };
    assert!(native_job_catalog_queries(
        NativeJobCatalogDialect::Dameng,
        &native_target,
        NativeJobCatalogPart::NativeAttributes
    )
    .unwrap()
    .is_empty());
}

#[test]
fn selected_scheduler_reads_preserve_exact_owner_and_name_as_literals() {
    let target = scheduler("Owner.With.Dot", "J'ob,Two");
    let queries = native_job_definition_queries(NativeJobCatalogDialect::OceanbaseOracle, &target).unwrap();
    assert_eq!(queries.len(), 2);
    assert_eq!(queries[0].source, "SYS.DBA_SCHEDULER_JOBS");
    assert_eq!(
        queries[0].sql,
        "SELECT J.* FROM SYS.DBA_SCHEDULER_JOBS J WHERE J.OWNER = 'Owner.With.Dot' AND J.JOB_NAME = 'J''ob,Two'"
    );
    assert_eq!(queries[1].source, "SYS.USER_SCHEDULER_JOBS");
    assert_eq!(queries[1].sql, "SELECT J.*, USER AS DBX_OWNER FROM SYS.USER_SCHEDULER_JOBS J WHERE USER = 'Owner.With.Dot' AND J.JOB_NAME = 'J''ob,Two'");
}

#[test]
fn own_scheduler_sections_do_not_require_the_omitted_owner_column() {
    let target = scheduler("Owner", "Job");
    for part in [NativeJobCatalogPart::Arguments, NativeJobCatalogPart::Running, NativeJobCatalogPart::History] {
        let queries = native_job_catalog_queries(NativeJobCatalogDialect::Oracle, &target, part).unwrap();
        assert_eq!(queries.len(), 3);
        let own = queries.last().unwrap();
        assert!(own.sql.contains("USER AS DBX_OWNER"));
        assert!(own.sql.contains("WHERE USER = 'Owner' AND J.JOB_NAME = 'Job'"));
        assert!(!own.sql.contains("J.OWNER"));
    }
}

#[test]
fn oceanbase_generation_uses_real_positive_job_identity_not_guard_rows() {
    let target = scheduler("Owner", "J'ob");
    let queries =
        native_job_catalog_queries(NativeJobCatalogDialect::OceanbaseOracle, &target, NativeJobCatalogPart::Generation)
            .unwrap();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].sql, "SELECT DISTINCT TO_CHAR(JOB) AS DBX_JOB_ID, TO_CHAR(GMT_CREATE, 'YYYY-MM-DD HH24:MI:SS.FF6') AS DBX_CREATED_AT FROM SYS.ALL_VIRTUAL_TENANT_SCHEDULER_JOB_REAL_AGENT WHERE POWNER = 'Owner' AND JOB_NAME = 'J''ob' AND JOB > 0");
}

#[test]
fn oceanbase_native_definition_attributes_are_identity_bound_but_separate_from_generation() {
    let target = scheduler("Owner.With.Dot", "J'ob");
    let queries = native_job_catalog_queries(
        NativeJobCatalogDialect::OceanbaseOracle,
        &target,
        NativeJobCatalogPart::NativeAttributes,
    )
    .unwrap();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].limit, 1);
    assert!(queries[0].sql.contains("POWNER AS DBX_OWNER, JOB_NAME, MAX_FAILURES"));
    assert!(queries[0].sql.contains("WHERE POWNER = 'Owner.With.Dot' AND JOB_NAME = 'J''ob' AND JOB > 0"));
    for dialect in [NativeJobCatalogDialect::Oracle, NativeJobCatalogDialect::Dameng] {
        assert!(native_job_catalog_queries(dialect, &target, NativeJobCatalogPart::NativeAttributes)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn dameng_native_sections_keep_all_step_and_schedule_fields_and_real_runtime() {
    let target = NativeJobRef::DamengNative {
        scope: scheduler("Owner", "Job").scope().clone(),
        job_id: "9007199254740993".into(),
        name: "J'ob".into(),
    };
    let steps =
        native_job_catalog_queries(NativeJobCatalogDialect::Dameng, &target, NativeJobCatalogPart::Steps).unwrap();
    assert_eq!(
        steps[0].sql,
        "SELECT J.*, CAST(J.ID AS VARCHAR(40)) AS DBX_CHILD_ID FROM SYSJOB.SYSJOBSTEPS J WHERE J.JOBID = 9007199254740993 ORDER BY J.SEQNO, J.NAME"
    );
    assert_eq!(steps[1].source, "SYSJOB.USER_JOBSTEPS_VIEW");
    let schedules =
        native_job_catalog_queries(NativeJobCatalogDialect::Dameng, &target, NativeJobCatalogPart::Schedules).unwrap();
    assert_eq!(
        schedules[0].sql,
        "SELECT J.*, CAST(J.ID AS VARCHAR(40)) AS DBX_CHILD_ID FROM SYSJOB.SYSJOBSCHEDULES J WHERE J.JOBID = 9007199254740993 ORDER BY J.NAME"
    );
    let running =
        native_job_catalog_queries(NativeJobCatalogDialect::Dameng, &target, NativeJobCatalogPart::Running).unwrap();
    assert_eq!(running.len(), 1);
    assert_eq!(running[0].sql, "SELECT J.* FROM SYSJOB.DBA_JOBS_RUNNING J WHERE J.JOB = 9007199254740993");
}

#[test]
fn legacy_id_validation_precedes_query_building_and_keeps_log_priv_schema_distinct() {
    let scope = scheduler("Owner", "Job").scope().clone();
    let invalid = NativeJobRef::Legacy { scope: scope.clone(), job_id: "1 OR 1=1".into() };
    assert!(native_job_definition_queries(NativeJobCatalogDialect::Oracle, &invalid).is_err());
    let target = NativeJobRef::Legacy { scope, job_id: "9007199254740993".into() };
    let queries = native_job_definition_queries(NativeJobCatalogDialect::Oracle, &target).unwrap();
    assert_eq!(
        queries[0].sql,
        "SELECT J.*, TO_CHAR(J.JOB) AS DBX_JOB_ID FROM SYS.DBA_JOBS J WHERE J.JOB = 9007199254740993"
    );
    assert!(native_job_catalog_queries(NativeJobCatalogDialect::Oracle, &target, NativeJobCatalogPart::History)
        .unwrap()
        .is_empty());
}

#[test]
fn histories_are_ordered_newest_first_and_do_not_use_a_different_dialects_error_columns() {
    let target = scheduler("Owner", "Job");
    for dialect in
        [NativeJobCatalogDialect::Oracle, NativeJobCatalogDialect::OceanbaseOracle, NativeJobCatalogDialect::Dameng]
    {
        let queries = native_job_catalog_queries(dialect, &target, NativeJobCatalogPart::History).unwrap();
        assert!(queries[0].sql.contains("ORDER BY J.LOG_DATE DESC, J.LOG_ID DESC"));
        assert!(queries[0].sql.ends_with(") WHERE ROWNUM <= 201"));
        assert_eq!(queries[0].limit, 200);
        assert!(!queries[0].sql.contains("ERROR#"));
    }
    let dm_native =
        NativeJobRef::DamengNative { scope: target.scope().clone(), job_id: "41".into(), name: "Job".into() };
    let dm_history =
        native_job_catalog_queries(NativeJobCatalogDialect::Dameng, &dm_native, NativeJobCatalogPart::History).unwrap();
    assert!(dm_history[0].sql.contains("ORDER BY J.EXEC_ID DESC"));
    assert!(dm_history[0].sql.ends_with(") WHERE ROWNUM <= 201"));
}

#[test]
fn paged_lists_do_not_read_business_bodies_and_escape_search_metacharacters() {
    let queries = native_job_list_queries(
        NativeJobCatalogDialect::Oracle,
        NativeJobKind::Scheduler,
        Some("Owner"),
        "J%_!'ob",
        100,
        50,
    )
    .unwrap();
    let sql = &queries[0].sql;
    assert!(!sql.contains("JOB_ACTION"));
    assert!(sql.contains("J.OWNER = 'Owner'"));
    assert!(sql.contains("UPPER(J.JOB_NAME) LIKE UPPER('%J!%!_!!''ob%') ESCAPE '!'"));
    assert!(sql.contains("DBX_ROW_NUM > 100 AND DBX_ROW_NUM <= 151"));
    assert_eq!(queries[0].limit, 50);
    assert!(queries.last().unwrap().sql.contains("USER AS DBX_OWNER"));
    assert!(!queries.last().unwrap().sql.contains("J.OWNER"));
    assert!(native_job_list_queries(NativeJobCatalogDialect::Oracle, NativeJobKind::Legacy, None, "", 0, 1001).is_err());
}

#[test]
fn dameng_native_list_can_identify_dbms_job_without_reading_or_duplicating_its_body() {
    let queries =
        native_job_list_queries(NativeJobCatalogDialect::Dameng, NativeJobKind::DamengNative, None, "", 0, 100)
            .unwrap();
    assert!(queries[0].sql.contains("CAST(J.ID AS VARCHAR(40)) AS DBX_JOB_ID"));
    assert!(queries[0].sql.contains("J.SYS_FLAG"));
    assert!(!queries[0].sql.contains("RUNNING"));
    let legacy =
        native_job_list_queries(NativeJobCatalogDialect::Dameng, NativeJobKind::Legacy, None, "", 0, 100).unwrap();
    assert!(legacy[0].sql.contains("J.SYS_FLAG = 2"));
}

#[test]
fn dameng_search_preserves_name_owner_and_description_matching_across_all_pages() {
    let queries = native_job_list_queries(
        NativeJobCatalogDialect::Dameng,
        NativeJobKind::DamengNative,
        Some("Owner"),
        "Ops%_'team",
        100,
        100,
    )
    .unwrap();
    for query in queries {
        assert!(query.sql.contains("J.USERNAME = 'Owner' AND (UPPER(J.NAME) LIKE"));
        assert!(query.sql.contains("OR UPPER(J.USERNAME) LIKE UPPER('%Ops!%!_''team%') ESCAPE '!'"));
        assert!(query.sql.contains("OR UPPER(J.DESCRIBE) LIKE UPPER('%Ops!%!_''team%') ESCAPE '!'"));
        assert!(query.sql.contains("DBX_ROW_NUM > 100 AND DBX_ROW_NUM <= 201"));
        assert!(!query.sql.contains("COMMAND"));
    }
}

#[test]
fn gaussdb_jobs_use_the_pg_job_catalog() {
    let legacy = NativeJobRef::Legacy { scope: scheduler("Owner", "Job").scope().clone(), job_id: "42".into() };
    let list = native_job_list_queries(
        NativeJobCatalogDialect::Gaussdb,
        NativeJobKind::Legacy,
        Some("public"),
        "nightly",
        0,
        100,
    )
    .unwrap();
    assert_eq!(list[0].source, "pg_catalog.pg_job");
    assert!(list[0].sql.contains("AS \"DBX_JOB_ID\""));
    assert!(list[0].sql.contains("AS \"BROKEN\""));
    assert!(list[0].sql.contains("J.nspname = 'public'"));
    assert!(list[0].sql.contains("UPPER(J.job_id::text)"));
    assert!(
        native_job_list_queries(NativeJobCatalogDialect::Gaussdb, NativeJobKind::Scheduler, None, "", 0, 100,).is_err()
    );

    let definition = native_job_definition_queries(NativeJobCatalogDialect::Gaussdb, &legacy).unwrap();
    assert_eq!(definition[0].source, "pg_catalog.pg_job");
    assert!(definition[0].sql.contains("LEFT JOIN pg_catalog.pg_job_proc P"));
    assert!(definition[0].sql.contains("J.job_id = 42"));

    let running =
        native_job_catalog_queries(NativeJobCatalogDialect::Gaussdb, &legacy, NativeJobCatalogPart::Running).unwrap();
    assert!(running[0].sql.contains("current_postgres_pid IS NOT NULL"));

    let history =
        native_job_catalog_queries(NativeJobCatalogDialect::Gaussdb, &legacy, NativeJobCatalogPart::History).unwrap();
    assert!(history.is_empty());

    let invalid = NativeJobRef::Legacy { scope: legacy.scope().clone(), job_id: "1 OR 1=1".into() };
    assert!(native_job_definition_queries(NativeJobCatalogDialect::Gaussdb, &invalid).is_err());
}

#[test]
fn scheduler_category_filters_before_paging_and_preserves_thousand_row_sentinel() {
    use dbx_sql_schema::native_jobs::native_job_list_queries_in_category;
    use dbx_types::native_jobs::NativeJobSchedulerCategory;
    for dialect in [NativeJobCatalogDialect::Oracle, NativeJobCatalogDialect::OceanbaseOracle] {
        for category in [
            NativeJobSchedulerCategory::Regular,
            NativeJobSchedulerCategory::Lightweight,
            NativeJobSchedulerCategory::InMemory,
        ] {
            let queries = native_job_list_queries_in_category(
                dialect,
                NativeJobKind::Scheduler,
                Some("Owner's"),
                "",
                1000,
                1000,
                Some(category),
            )
            .unwrap();
            for query in queries {
                assert!(query.sql.contains("J.JOB_STYLE"));
                assert!(query.sql.contains("= 'Owner''s'"));
                assert!(query.sql.contains("DBX_ROW_NUM > 1000 AND DBX_ROW_NUM <= 2001"));
                let style_position = query.sql.find("J.JOB_STYLE IN (").unwrap();
                assert!(style_position < query.sql.find(") WHERE DBX_ROW_NUM").unwrap());
                for style in category.styles() {
                    assert!(query.sql.contains(&format!("'{style}'")));
                }
                if dialect == NativeJobCatalogDialect::Oracle && category == NativeJobSchedulerCategory::Regular {
                    assert!(query.sql.contains("NOT EXISTS (SELECT 1 FROM SYS."));
                    assert!(query.sql.contains("L.PRIV_USER ="));
                    assert!(query.sql.contains("TO_CHAR(L.JOB)"));
                    assert!(!query.sql.contains("L.LOG_USER ="));
                    assert!(!query.sql.contains("JOB_NAME NOT LIKE"));
                } else {
                    assert!(!query.sql.contains("NOT EXISTS"));
                }
            }
        }
    }
    assert!(native_job_list_queries_in_category(
        NativeJobCatalogDialect::Oracle,
        NativeJobKind::Legacy,
        None,
        "",
        0,
        1000,
        Some(NativeJobSchedulerCategory::Regular)
    )
    .is_err());
}

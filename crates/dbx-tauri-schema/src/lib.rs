mod commands;

macro_rules! define_registry {
    ($($command:ident),+ $(,)?) => {
        const COMMANDS: &[&str] = &[$(stringify!($command)),+];

        pub fn invoke_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$(commands::$command),+]
        }
    };
}

define_registry![
    list_databases,
    list_sqlserver_sidebar_databases,
    list_database_metadata,
    list_database_storage,
    list_xugu_tablespaces,
    get_sqlserver_completion_context,
    list_doris_catalogs,
    list_doris_catalog_databases,
    get_sqlserver_server_object_support,
    list_sqlserver_server_triggers,
    get_sqlserver_server_trigger_definition,
    get_sqlserver_linked_server_properties,
    test_sqlserver_linked_server,
    list_sqlserver_linked_servers,
    list_sqlserver_linked_server_catalogs,
    list_sqlserver_linked_server_schemas,
    list_sqlserver_linked_server_tables,
    list_tables,
    list_table_children,
    get_table_comment,
    get_mysql_table_auto_increment,
    list_objects,
    list_object_statistics,
    list_completion_objects,
    completion_assistant_search,
    get_object_source,
    get_event_info,
    get_custom_type_details,
    native_job_open_context,
    native_job_list,
    native_job_references,
    native_job_read,
    native_job_prepare,
    native_job_apply,
    native_job_status,
    native_job_cancel,
    get_oracle_type_management_snapshot,
    build_oracle_type_management_sql,
    verify_oracle_type_data,
    prepare_oracle_type_evolution,
    list_schemas,
    list_schema_infos,
    list_data_types,
    get_columns,
    get_table_metadata_batch,
    get_plugin_table_metadata,
    get_all_columns,
    get_sqlserver_column_metadata,
    list_indexes,
    list_reference_key_columns,
    list_reference_keys,
    list_foreign_keys,
    list_foreign_keys_for_database,
    load_schema_diff_metadata,
    list_triggers,
    list_constraints,
    list_partitions,
    get_table_partition_status,
    get_table_partitioning,
    list_doris_partitions,
    list_invalid_indexes,
    list_subpartitions,
    get_table_ddl,
    list_functions,
    load_schema_diff_routines,
    prepare_oracle_routine_save,
    prepare_oracle_routine_plan,
    prepare_oracle_routine_recovery,
    execute_oracle_routine_operation,
    observe_oracle_routine_operation,
    update_oracle_routine_operation_references,
    list_sequences,
    list_rules,
    list_owners,
    get_table_owner,
    list_extensions,
    list_available_extensions,
    list_event_triggers,
];

pub fn handles(command: &str) -> bool {
    COMMANDS.contains(&command)
}

pub fn route(
    main_handler: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    let schema_handler = invoke_handler();
    move |invoke| {
        if handles(invoke.message.command()) {
            schema_handler(invoke)
        } else {
            main_handler(invoke)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{handles, COMMANDS};

    #[test]
    fn handles_only_schema_commands_including_native_jobs() {
        assert_eq!(COMMANDS.len(), 78);
        assert!(handles("list_databases"));
        assert!(handles("list_sqlserver_sidebar_databases"));
        assert!(handles("list_doris_partitions"));
        assert!(handles("list_table_children"));
        assert!(handles("get_table_metadata_batch"));
        assert!(handles("load_schema_diff_metadata"));
        assert!(handles("load_schema_diff_routines"));
        assert!(handles("prepare_oracle_routine_save"));
        assert!(handles("prepare_oracle_routine_plan"));
        assert!(handles("prepare_oracle_routine_recovery"));
        assert!(handles("execute_oracle_routine_operation"));
        assert!(handles("observe_oracle_routine_operation"));
        assert!(handles("update_oracle_routine_operation_references"));
        assert!(handles("list_event_triggers"));
        assert!(handles("get_sqlserver_server_object_support"));
        assert!(handles("list_sqlserver_server_triggers"));
        assert!(handles("get_sqlserver_server_trigger_definition"));
        assert!(handles("get_sqlserver_linked_server_properties"));
        assert!(handles("test_sqlserver_linked_server"));
        for command in [
            "native_job_open_context",
            "native_job_list",
            "native_job_references",
            "native_job_read",
            "native_job_prepare",
            "native_job_apply",
            "native_job_status",
            "native_job_cancel",
            "get_oracle_type_management_snapshot",
            "build_oracle_type_management_sql",
            "verify_oracle_type_data",
            "prepare_oracle_type_evolution",
        ] {
            assert!(handles(command), "{command}");
        }
        assert!(!handles("prepare_schema_diff"));
        assert!(!handles("load_connections"));
    }
}

//! Short-lived metadata sessions for one read-only Dameng structure preview.
//! Each Agent session serializes JDBC calls. Reuse a small fixed set across
//! chunks, never the workload session or another preview's connections.
use super::*;
use crate::schema::EphemeralAgentMetadataSession;
use futures::future::join_all;

pub(super) const WIDTH: usize = 4;
const CATALOG_LIMIT: usize = 4096;

#[derive(Default)]
pub(super) struct Preview {
    sessions: Vec<EphemeralAgentMetadataSession>,
    pub(super) targets: Option<HashSet<String>>,
    pub(super) comments: HashMap<String, Option<String>>,
}

impl Preview {
    pub(super) async fn open(&mut self, state: &AppState, request: &TransferRequest) {
        let id = &request.source_connection_id;
        let database = Some(request.source_database.as_str());
        // If the server restricts concurrent logins, keep the lanes already
        // acquired. Zero lanes selects the ordinary sequential planner.
        for _ in 0..WIDTH {
            let session = EphemeralAgentMetadataSession::open(state, id, database, "dm-preview").await;
            if session.client_session_id().is_none()
                || state
                    .get_or_create_metadata_pool_for_session(id, database, session.client_session_id())
                    .await
                    .is_err()
            {
                session.finish(state, id, database).await;
                break;
            }
            self.sessions.push(session);
        }
    }

    pub(super) fn width(&self) -> usize {
        self.sessions.len().max(1)
    }

    pub(super) fn session(&self, index: usize) -> Option<&str> {
        self.sessions.get(index)?.client_session_id()
    }

    pub(super) async fn finish(self, state: &AppState, request: &TransferRequest) {
        join_all(
            self.sessions
                .into_iter()
                .map(|session| session.finish(state, &request.source_connection_id, Some(&request.source_database))),
        )
        .await;
    }

    pub(super) async fn load_catalogs(&mut self, state: &AppState, request: &TransferRequest) {
        async fn catalog(state: &AppState, id: &str, database: &str, schema: &str) -> Option<Vec<db::TableInfo>> {
            let rows = Box::pin(crate::schema::list_tables_core(
                state,
                id,
                database,
                schema,
                None,
                Some(CATALOG_LIMIT),
                None,
                None,
                None,
            ))
            .await
            .ok()?;
            // A full page cannot prove absence. Fall back to targeted lookups.
            (rows.len() < CATALOG_LIMIT).then_some(rows)
        }
        self.targets = catalog(state, &request.target_connection_id, &request.target_database, &request.target_schema)
            .await
            .map(|rows| rows.into_iter().map(|row| row.name).collect());
        if let Some(rows) =
            catalog(state, &request.source_connection_id, &request.source_database, &request.source_schema).await
        {
            self.comments = rows.into_iter().map(|row| (row.name, row.comment)).collect();
        }
    }

    pub(super) async fn sorted_tables(
        &self,
        state: &AppState,
        request: &TransferRequest,
        progress: &PreviewCallback<'_>,
    ) -> Result<Option<(Vec<String>, HashMap<String, Vec<db::ForeignKeyInfo>>)>, String> {
        let mut keys = HashMap::new();
        let mut dependencies = Vec::new();
        for chunk in request.tables.chunks(self.width()) {
            let results = join_all(chunk.iter().enumerate().map(|(i, table)| async move {
                if self.session(i).is_none() {
                    return crate::schema::list_foreign_keys_core(
                        state,
                        &request.source_connection_id,
                        &request.source_database,
                        &request.source_schema,
                        table,
                    )
                    .await;
                }
                crate::schema::list_foreign_keys_core_for_session(
                    state,
                    &request.source_connection_id,
                    &request.source_database,
                    &request.source_schema,
                    table,
                    self.session(i),
                )
                .await
            }))
            .await;
            for (table, result) in chunk.iter().zip(results) {
                let Ok(fks) = result else { return Ok(None) };
                dependencies.extend(fks.iter().map(|fk| (table.clone(), fk.ref_table.clone())));
                keys.insert(table.clone(), fks);
            }
            progress(TransferPreviewProgress {
                foreign_keys: true,
                completed: keys.len(),
                total: request.tables.len(),
            })?;
        }
        Ok(Some((sort_table_names_by_dependencies(&request.tables, &dependencies, true), keys)))
    }
}

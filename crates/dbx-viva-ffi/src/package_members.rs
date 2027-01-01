//! The procedures and functions of a package of Oracle, which the sidebar lists in it.

use dbx_core::db::{
    CompletionAssistantCandidateKind, CompletionAssistantMatchMode, CompletionAssistantObjectKind,
    CompletionAssistantRequest,
};
use dbx_core::schema::completion_assistant_search_core;
use serde::Serialize;

use crate::session::Session;
use crate::tree::ObjectRequest;

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct PackageMember {
    name: String,
    /// `PROCEDURE` or `FUNCTION`.
    kind: &'static str,
    signature: String,
}

impl Session {
    pub(crate) fn package_members(&self, object: ObjectRequest) -> Result<Vec<PackageMember>, String> {
        let schema = self.query_schema(&object.target)?;
        let ObjectRequest { target, name, .. } = object;
        // As `loadPackageMembers` of the web client asks for them.
        let request = CompletionAssistantRequest {
            connection_id: target.connection_id,
            database: target.database,
            schema: Some(schema.clone()),
            object_kinds: vec![CompletionAssistantObjectKind::Routine],
            mask: String::new(),
            case_sensitive: true,
            global_search: false,
            max_results: Some(1000),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: Some(schema),
            parent_name: Some(name),
            match_mode: Some(CompletionAssistantMatchMode::Prefix),
        };
        let response = self.run(move |state| async move { completion_assistant_search_core(&state, request).await })?;
        let mut members: Vec<PackageMember> = Vec::new();
        for candidate in response.candidates {
            let kind = match candidate.kind {
                CompletionAssistantCandidateKind::Procedure => "PROCEDURE",
                CompletionAssistantCandidateKind::Function => "FUNCTION",
                _ => continue,
            };
            let signature = candidate.signature.unwrap_or_default().trim().to_string();
            let member = PackageMember { name: candidate.name, kind, signature };
            if !member.name.trim().is_empty() && !members.contains(&member) {
                members.push(member);
            }
        }
        Ok(members)
    }
}

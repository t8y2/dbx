//! The files that a plugin reaches, to look through.

use dbx_core::plugins::{PluginFilesystemListResult, PluginFilesystemReadResult};
use serde::Deserialize;

use crate::session::Session;

const PAGE: u32 = 200;
const PREVIEW: u64 = 256 * 1024;

#[derive(Deserialize)]
pub(crate) struct FilesOf {
    plugin: String,
    provider: String,
    /// Empty for a provider without one.
    connection: String,
    uri: String,
    #[serde(default)]
    cursor: String,
}

impl Session {
    pub(crate) fn plugin_files(&self, of: FilesOf) -> Result<PluginFilesystemListResult, String> {
        self.run(move |state| async move {
            let (connection, cursor) = (Some(of.connection.as_str()), Some(of.cursor.as_str()));
            let host = &state.plugin_host;
            host.list_filesystem_entries(&of.plugin, &of.provider, connection, Some(&of.uri), cursor, Some(PAGE)).await
        })
    }

    pub(crate) fn read_plugin_file(&self, of: FilesOf) -> Result<PluginFilesystemReadResult, String> {
        self.run(move |state| async move {
            let host = &state.plugin_host;
            host.read_filesystem_file(&of.plugin, &of.provider, Some(&of.connection), &of.uri, Some(PREVIEW)).await
        })
    }
}

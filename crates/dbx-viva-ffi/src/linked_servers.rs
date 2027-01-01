//! The servers a SQL Server reaches, with their databases and schemas. Their tables are
//! read as those of a schema whose name holds all three, which the core takes apart again;
//! the web client writes the same name in `sqlServerLinkedServers.ts`.

use dbx_core::schema;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target};

/// What `encodeURIComponent` leaves as it is.
const PART: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Deserialize)]
pub(crate) struct LinkedRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(default)]
    server: String,
    #[serde(default)]
    catalog: String,
}

#[derive(Serialize, Default)]
pub(crate) struct LinkedEntry {
    name: String,
    comment: String,
    /// Of a schema: what the core takes as the schema of its tables.
    place: String,
}

impl Session {
    pub(crate) fn tree_linked(&self, request: LinkedRequest) -> Result<Vec<LinkedEntry>, String> {
        let LinkedRequest { target, server, catalog } = request;
        self.run(move |state| async move {
            let id = &target.connection_id;
            // The core reads these from the connection as it is, and lists none without one.
            state.get_or_create_pool(id, None).await?;
            if server.is_empty() {
                let servers = schema::list_sqlserver_linked_servers_core(&state, id).await?;
                return Ok(servers
                    .into_iter()
                    .map(|server| {
                        let about: Vec<String> =
                            [server.product, server.provider, server.data_source].into_iter().flatten().collect();
                        LinkedEntry { name: server.name, comment: about.join(" / "), ..Default::default() }
                    })
                    .collect());
            }
            if catalog.is_empty() {
                let catalogs = schema::list_sqlserver_linked_server_catalogs_core(&state, id, &server).await?;
                return Ok(catalogs
                    .into_iter()
                    .map(|catalog| LinkedEntry { name: catalog.name, ..Default::default() })
                    .collect());
            }
            let schemas = schema::list_sqlserver_linked_server_schemas_core(&state, id, &server, &catalog).await?;
            Ok(schemas
                .into_iter()
                .map(|name| LinkedEntry { place: linked_schema(&server, &catalog, &name), name, ..Default::default() })
                .collect())
        })
    }
}

fn linked_schema(server: &str, catalog: &str, schema: &str) -> String {
    let parts = [server, catalog, schema].map(|part| utf8_percent_encode(part, PART).to_string());
    format!("__dbx_sqlserver_linked__:{}", parts.join("|"))
}

#[cfg(test)]
mod tests {
    use dbx_core::sql_dialect::parse_sqlserver_linked_schema_ref;

    #[test]
    fn the_core_takes_a_linked_schema_apart() {
        let name = super::linked_schema("主 1", "a|b%", "dbo]");
        assert_eq!(name, "__dbx_sqlserver_linked__:%E4%B8%BB%201|a%7Cb%25|dbo%5D");
        let linked = parse_sqlserver_linked_schema_ref(&name).unwrap();
        assert_eq!((&*linked.server, &*linked.catalog, &*linked.schema), ("主 1", "a|b%", "dbo]"));
    }
}

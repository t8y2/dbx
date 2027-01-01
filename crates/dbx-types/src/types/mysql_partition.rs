//! Native MySQL catalog facts. These are never accepted as a client-provided write baseline.
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub collation: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UniqueKey {
    pub name: String,
    /// Only whole columns count towards partition-key coverage. A prefix or
    /// expression must never turn into an implicit KEY() column.
    pub columns: Vec<String>,
    pub partial: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionDependencies {
    pub columns: Vec<PartitionColumn>,
    pub unique_keys: Vec<UniqueKey>,
    pub has_foreign_keys: bool,
    pub has_fulltext: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionLeaf {
    pub name: String,
    pub position: u32,
    pub comment: String,
    /// Decimal text: metadata estimates can exceed the JS safe integer range.
    pub estimated_rows: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionEntry {
    #[serde(flatten)]
    pub parent: PartitionLeaf,
    /// Display only. Never concatenate PARTITION_DESCRIPTION into a statement.
    pub description: Option<String>,
    pub children: Vec<PartitionLeaf>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionLayout {
    pub method: String,
    pub expression: Option<String>,
    pub submethod: Option<String>,
    pub subexpression: Option<String>,
    pub entries: Vec<PartitionEntry>,
}

/// A missing table is distinct from an existing, unpartitioned base table.
/// Keep the raw CREATE statement and server identity out of transport DTOs.
#[derive(Clone, PartialEq, Eq)]
pub struct PartitionCatalog {
    pub database: String,
    pub table: String,
    pub server_version: String,
    pub server_comment: String,
    pub server_uuid: String,
    pub sql_mode: String,
    pub time_zone: String,
    pub character_set: String,
    pub collation: String,
    pub engine: String,
    pub create_table: Option<String>,
    pub layout: Option<PartitionLayout>,
    pub dependencies: PartitionDependencies,
}

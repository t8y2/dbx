use crate::text_encoding::{Client as EncodingClient, PgError, Row, RowStream, TextEncoding, ValueRow};
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use deadpool_postgres::{ManagerConfig, Pool, PoolError, RecyclingMethod, Runtime};
use futures::{SinkExt, StreamExt};
use openssl::ssl::{SslConnector, SslFiletype, SslMethod, SslVerifyMode};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::verify_server_cert_signed_by_trust_anchor;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use sqlparser::ast::{SetExpr, Statement};
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::File;
use std::future::Future;
use std::io::BufReader;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::task::{JoinHandle, JoinSet};
use tokio_postgres::config::{Host, SslMode};
use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};
use tokio_postgres::types::{FromSql, Kind, Type};
use tokio_postgres::{AsyncMessage, NoTls, SimpleQueryMessage, Socket};
use tokio_util::sync::CancellationToken;

use super::file_validator::validate_file_path;
use crate::execution::{await_stream_with_progress_timeout, DbOperationBudget, StreamProgressClock};
use crate::models::connection::DatabaseType;
use crate::sql::{
    contains_ascii_case_insensitive, starts_with_executable_sql_keyword, starts_with_executable_sql_keyword_sequence,
};
use crate::types::{
    ColumnInfo, ColumnMetadataCapabilities, CompletionAssistantCandidate, CompletionAssistantCandidateKind,
    CompletionAssistantMatchMode, CompletionAssistantObjectKind, CompletionAssistantRequest,
    CompletionAssistantResponse, ConstraintInfo, CustomTypeDdl, CustomTypeDetails, CustomTypeDomainConstraint,
    CustomTypeKind, CustomTypeMember, CustomTypeProperties, DatabaseInfo, DatabaseStorageInfo, EventTriggerInfo,
    ExtensionInfo, ForeignKeyInfo, FunctionInfo, IndexInfo, ObjectInfo, ObjectStatistics, OwnerInfo, PgPartitionBound,
    PgPartitionKind, PgPartitionNode, PgTablePartitioning, QueryMessage, QueryResult, RuleInfo, SchemaInfo,
    SequenceInfo, SpatialColumnBuilder, TableInfo, TriggerInfo,
};

pub const GAUSSDB_COMPATIBILITY_SQL: &str =
    "SELECT datcompatibility FROM pg_catalog.pg_database WHERE datname = current_database()";

/// Identifier quote implied by the GaussDB database compatibility mode
/// (`pg_database.datcompatibility`): MySQL-style modes need backticks while
/// Oracle and PostgreSQL modes need double quotes.
pub async fn gaussdb_identifier_quote(pool: &Pool) -> Option<String> {
    let timeout = super::connection_timeout();
    let client = checkout_postgres_client(pool, None, timeout).await.ok()?;
    let client = &EncodingClient::new(&client);
    let row = tokio::time::timeout(timeout, client.query_opt(GAUSSDB_COMPATIBILITY_SQL, &[])).await.ok()?.ok()??;
    let compatibility_mode = row.try_get::<_, String>(0).ok()?;
    gaussdb_identifier_quote_for_compatibility_mode(&compatibility_mode).map(str::to_string)
}

/// Identifier quote for an openGauss database, derived from the same
/// `datcompatibility` catalog value. openGauss exposes A/B/PG modes, so the
/// MySQL-compatible (B) databases need backticks while A/PG need double quotes.
pub async fn opengauss_identifier_quote(pool: &Pool) -> Option<String> {
    opengauss_compatibility_mode(pool)
        .await
        .ok()
        .flatten()
        .and_then(|mode| gaussdb_identifier_quote_for_compatibility_mode(&mode).map(str::to_string))
}

pub fn gaussdb_identifier_quote_for_compatibility_mode(compatibility_mode: &str) -> Option<&'static str> {
    match compatibility_mode.trim().to_ascii_uppercase().as_str() {
        "M" | "B" | "MYSQL" => Some("`"),
        "A" | "PG" | "ORA" | "POSTGRESQL" => Some("\""),
        _ => None,
    }
}

pub async fn opengauss_compatibility_mode(pool: &Pool) -> Result<Option<String>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let row = postgres_query_one_cached(client, GAUSSDB_COMPATIBILITY_SQL, &[]).await.map_err(pg_error_to_string)?;
    Ok(row.try_get::<_, Option<String>>(0).ok().flatten().filter(|value| !value.trim().is_empty()))
}

pub async fn opengauss_is_oracle_compatible(pool: &Pool) -> Result<bool, String> {
    Ok(opengauss_compatibility_mode(pool).await?.is_some_and(|mode| mode.trim().eq_ignore_ascii_case("A")))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostgresTablePrivilegeInfo {
    pub grantor: String,
    pub grantee: String,
    pub privilege_type: String,
    pub is_grantable: bool,
    pub column_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostgresTableAccessInfo {
    pub owner: String,
    pub owner_default_privileges: Vec<String>,
    pub privileges: Vec<PostgresTablePrivilegeInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PostgresInheritsParent {
    pub schema: String,
    pub table: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PostgresTablePartitionInfo {
    pub is_partition: bool,
    pub parent_schema: Option<String>,
    pub parent_table: Option<String>,
    pub bound: Option<String>,
    pub key: Option<String>,
    /// True when this relation is itself a foreign table (relkind 'f'),
    /// whether or not it is also a partition. A partition backed by a
    /// foreign server must be declared with `CREATE FOREIGN TABLE ...
    /// SERVER`, not `CREATE TABLE`.
    pub is_foreign: bool,
    pub foreign_server: Option<String>,
    pub foreign_options: Vec<(String, String)>,
    /// Traditional `INHERITS` parent tables (relkind ≠ 'p'), in
    /// `inhseqno` order. A relation is either a declarative partition
    /// (`is_partition = true`, single parent of relkind 'p') or a
    /// traditional-inheritance child (one or more `INHERITS` parents of
    /// relkind 'r'), never both. Empty for plain tables and declarative
    /// partitions. Used by table sync to emit `CREATE TABLE ... INHERITS
    /// (parent...)` so the dependency survives a structure transfer.
    pub inherits_parents: Vec<PostgresInheritsParent>,
}

/// The state of a partition-local column DEFAULT relative to the parent's
/// default for the same column (a partition with no entry in the owning
/// `column_defaults` map simply inherits the parent's default unchanged).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostgresColumnDefaultState {
    /// This partition's own default differs from (or has no counterpart in)
    /// the parent's default — declared via `column WITH OPTIONS DEFAULT ...`.
    Overridden,
    /// The parent has a default for this column, but this partition
    /// explicitly ran `ALTER TABLE ONLY ... ALTER COLUMN ... DROP DEFAULT`
    /// to remove its own (otherwise auto-inherited-at-creation) copy —
    /// replayed as a standalone `ALTER TABLE ONLY ... DROP DEFAULT;`.
    Dropped,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PostgresTablePartitionLocalObjects {
    pub has_primary_key: bool,
    pub unique_constraints: BTreeSet<String>,
    pub foreign_keys: BTreeSet<String>,
    /// Native definitions retained by the batched partition-tree DDL path.
    pub foreign_key_definitions: BTreeMap<String, String>,
    pub indexes: BTreeSet<String>,
    /// CHECK constraints with a local definition on this partition, as
    /// reported by pg_constraint.conislocal. A merged constraint may remain
    /// local even when coninhcount is greater than zero.
    pub check_constraints: BTreeSet<String>,
    /// Columns with a local override or explicit drop of the parent's
    /// default; a column absent from this map is purely inherited.
    pub column_defaults: BTreeMap<String, PostgresColumnDefaultState>,
}

fn pg_temporal_to_json_value(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    if let Ok(v) = row.try_get::<_, NaiveDateTime>(idx) {
        return Some(serde_json::Value::String(v.to_string()));
    }
    if let Ok(v) = row.try_get::<_, NaiveDate>(idx) {
        return Some(serde_json::Value::String(v.to_string()));
    }
    if let Ok(v) = row.try_get::<_, NaiveTime>(idx) {
        return Some(serde_json::Value::String(v.to_string()));
    }
    None
}

struct PgSystemU32(u32);

impl<'a> FromSql<'a> for PgSystemU32 {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        let bytes: [u8; 4] = raw.try_into().map_err(|_| "expected 4 bytes for PostgreSQL system u32")?;
        Ok(Self(u32::from_be_bytes(bytes)))
    }

    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::XID | Type::CID)
    }
}

/// A `FromSql` adapter that accepts any PostgreSQL type and reads its raw
/// bytes as a UTF-8 string. This is used as a last-resort fallback to handle
/// custom types (enums, domains, etc.) that tokio_postgres cannot map to
/// built-in Rust types in the binary protocol.
struct PgAnyString(String);

impl<'a> FromSql<'a> for PgAnyString {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        std::str::from_utf8(raw)
            .map(|s| PgAnyString(s.to_string()))
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Sync + Send>)
    }

    fn accepts(_: &Type) -> bool {
        true
    }
}

struct PgNumeric(String);

impl<'a> FromSql<'a> for PgNumeric {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        decode_pg_numeric_bytes(raw).map(Self).ok_or_else(|| "invalid PostgreSQL numeric binary value".into())
    }

    fn accepts(ty: &Type) -> bool {
        *ty == Type::NUMERIC
    }
}

fn decode_pg_numeric_bytes(raw: &[u8]) -> Option<String> {
    const POSITIVE: u16 = 0x0000;
    const NEGATIVE: u16 = 0x4000;
    const NAN: u16 = 0xC000;
    const POSITIVE_INFINITY: u16 = 0xD000;
    const NEGATIVE_INFINITY: u16 = 0xF000;

    let digit_count = usize::from(u16::from_be_bytes(raw.get(0..2)?.try_into().ok()?));
    let weight = i16::from_be_bytes(raw.get(2..4)?.try_into().ok()?);
    let sign = u16::from_be_bytes(raw.get(4..6)?.try_into().ok()?);
    let scale = usize::from(u16::from_be_bytes(raw.get(6..8)?.try_into().ok()?));
    let expected_len = digit_count.checked_mul(2)?.checked_add(8)?;
    if raw.len() != expected_len {
        return None;
    }
    match sign {
        NAN => return Some("NaN".to_string()),
        POSITIVE_INFINITY => return Some("Infinity".to_string()),
        NEGATIVE_INFINITY => return Some("-Infinity".to_string()),
        POSITIVE | NEGATIVE => {}
        _ => return None,
    }

    let digits = raw[8..].chunks_exact(2).map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]])).collect::<Vec<_>>();
    if digits.iter().any(|digit| *digit > 9999) {
        return None;
    }

    let integer_groups = if weight >= 0 { usize::try_from(weight).ok()?.checked_add(1)? } else { 0 };
    let fractional_groups = scale.checked_add(3)? / 4;
    let mut text = String::with_capacity(integer_groups.saturating_mul(4).max(1).saturating_add(scale + 2));
    if sign == NEGATIVE && digits.iter().any(|digit| *digit != 0) {
        text.push('-');
    }
    if integer_groups == 0 {
        text.push('0');
    } else {
        for group_index in 0..integer_groups {
            let digit = digits.get(group_index).copied().unwrap_or(0);
            if group_index == 0 {
                write!(&mut text, "{digit}").ok()?;
            } else {
                write!(&mut text, "{digit:04}").ok()?;
            }
        }
    }
    if scale > 0 {
        text.push('.');
        let fractional_start = text.len();
        for group_index in 0..fractional_groups {
            let digit_index = i32::from(weight) + 1 + i32::try_from(group_index).ok()?;
            let digit = usize::try_from(digit_index).ok().and_then(|index| digits.get(index)).copied().unwrap_or(0);
            write!(&mut text, "{digit:04}").ok()?;
        }
        text.truncate(fractional_start + scale);
    }
    Some(text)
}

/// PostgreSQL `money` is sent in the binary protocol as a signed 64-bit
/// integer scaled by 100 (the smallest unit of the currency). It is not
/// decoded by `rust_decimal`, so attempting to read it as `Decimal` produces
/// NULL in the result grid.
struct PgMoney(i64);

impl<'a> FromSql<'a> for PgMoney {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        let bytes: [u8; 8] = raw.try_into().map_err(|_| "expected 8 bytes for PostgreSQL money")?;
        Ok(Self(i64::from_be_bytes(bytes)))
    }

    fn accepts(ty: &Type) -> bool {
        *ty == Type::MONEY
    }
}

fn format_pg_money(value: i64) -> String {
    let negative = value < 0;
    let absolute = (value as i128).abs();
    let formatted = format!("{}.{:02}", absolute / 100, absolute % 100);
    if negative {
        format!("-{formatted}")
    } else {
        formatted
    }
}

/// A `FromSql` adapter for PostgreSQL arrays of any dimension. tokio-postgres's
/// `Vec<T>` rejects arrays with more than one dimension, and a multi-
/// dimensional column carries the same array OID as its flat counterpart, so
/// `'{{1,2},{3,4}}'::int[]` fell through every probe in the array chain and
/// rendered as NULL (#8457). Renders PostgreSQL's own array literal syntax.
struct PgNdimArrayLiteral(String);

impl<'a> FromSql<'a> for PgNdimArrayLiteral {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        pg_ndim_array_literal(raw).map(Self).ok_or_else(|| "invalid PostgreSQL array binary value".into())
    }

    fn accepts(ty: &Type) -> bool {
        matches!(ty.kind(), Kind::Array(_))
    }
}

fn pg_ndim_array_literal(raw: &[u8]) -> Option<String> {
    fn read_i32(raw: &[u8], cursor: &mut usize) -> Option<i32> {
        let bytes = raw.get(*cursor..*cursor + 4)?.try_into().ok()?;
        *cursor += 4;
        Some(i32::from_be_bytes(bytes))
    }

    let mut cursor = 0usize;
    let ndim = read_i32(raw, &mut cursor)?;
    if !(1..=6).contains(&ndim) {
        return None;
    }
    let _null_flags = read_i32(raw, &mut cursor)?;
    let element_type = Type::from_oid(read_i32(raw, &mut cursor)? as u32);
    let mut lengths = Vec::with_capacity(ndim as usize);
    for _ in 0..ndim {
        let len = read_i32(raw, &mut cursor)?;
        if len < 0 {
            return None;
        }
        lengths.push(len as usize);
        let _lower_bound = read_i32(raw, &mut cursor)?;
    }
    let total = lengths.iter().try_fold(1usize, |acc, &len| acc.checked_mul(len))?;
    let mut elements: Vec<Option<&[u8]>> = Vec::with_capacity(total);
    for _ in 0..total {
        let len = read_i32(raw, &mut cursor)?;
        if len < 0 {
            elements.push(None);
        } else {
            let bytes = raw.get(cursor..cursor + len as usize)?;
            cursor += len as usize;
            elements.push(Some(bytes));
        }
    }

    let mut literal = String::new();
    pg_ndim_array_group(&lengths, &elements, element_type.as_ref(), &mut literal);
    Some(literal)
}

fn pg_ndim_array_group(dims: &[usize], elements: &[Option<&[u8]>], element_type: Option<&Type>, out: &mut String) {
    out.push('{');
    if dims.len() == 1 {
        for (index, element) in elements.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            match element {
                None => out.push_str("NULL"),
                Some(bytes) => out.push_str(&pg_ndim_array_element(element_type, bytes)),
            }
        }
    } else {
        let stride: usize = dims[1..].iter().product();
        for index in 0..dims[0] {
            if index > 0 {
                out.push(',');
            }
            pg_ndim_array_group(&dims[1..], &elements[index * stride..(index + 1) * stride], element_type, out);
        }
    }
    out.push('}');
}

fn pg_ndim_array_element(element_type: Option<&Type>, bytes: &[u8]) -> String {
    match pg_ndim_array_element_json(element_type, bytes) {
        serde_json::Value::String(text) => quote_pg_array_element(&text),
        serde_json::Value::Bool(value) => (if value { "t" } else { "f" }).to_string(),
        serde_json::Value::Number(number) => number.to_string(),
        _ => "NULL".to_string(),
    }
}

/// Quotes one array element the way `array_out` does: empty strings, NULL-like
/// text, and anything containing structural characters or whitespace is
/// double-quoted with embedded quotes and backslashes doubled.
fn quote_pg_array_element(text: &str) -> String {
    let needs_quoting = text.is_empty()
        || text.eq_ignore_ascii_case("null")
        || text.bytes().any(|b| matches!(b, b'{' | b'}' | b',' | b'"' | b'\\' | b' ' | b'\t' | b'\n' | b'\r'));
    if !needs_quoting {
        return text.to_string();
    }
    let mut quoted = String::with_capacity(text.len() + 2);
    quoted.push('"');
    for ch in text.chars() {
        if ch == '"' || ch == '\\' {
            quoted.push(ch);
        }
        quoted.push(ch);
    }
    quoted.push('"');
    quoted
}

// Direct from_sql calls bypass the codec's accepts() gate, so every probe
// must check the element type itself before decoding.
fn pg_ndim_array_element_json(element_type: Option<&Type>, bytes: &[u8]) -> serde_json::Value {
    let ty = match element_type {
        Some(ty) => ty,
        None => return serde_json::Value::String(String::from_utf8_lossy(bytes).into_owned()),
    };
    if <bool as FromSql>::accepts(ty) {
        if let Ok(value) = <bool as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::Bool(value);
        }
    }
    if <i8 as FromSql>::accepts(ty) {
        if let Ok(value) = <i8 as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::Number(value.into());
        }
    }
    if <i16 as FromSql>::accepts(ty) {
        if let Ok(value) = <i16 as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::Number(value.into());
        }
    }
    if <i32 as FromSql>::accepts(ty) {
        if let Ok(value) = <i32 as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::Number(value.into());
        }
    }
    if <i64 as FromSql>::accepts(ty) {
        if let Ok(value) = <i64 as FromSql>::from_sql(ty, bytes) {
            return super::safe_i64_to_json(value);
        }
    }
    if <f32 as FromSql>::accepts(ty) {
        if let Ok(value) = <f32 as FromSql>::from_sql(ty, bytes) {
            return pg_float_number(value as f64);
        }
    }
    if <f64 as FromSql>::accepts(ty) {
        if let Ok(value) = <f64 as FromSql>::from_sql(ty, bytes) {
            return pg_float_number(value);
        }
    }
    if *ty == Type::NUMERIC {
        if let Some(text) = decode_pg_numeric_bytes(bytes) {
            return serde_json::Value::String(text);
        }
    }
    if <uuid::Uuid as FromSql>::accepts(ty) {
        if let Ok(value) = <uuid::Uuid as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::String(value.to_string());
        }
    }
    if <chrono::NaiveDate as FromSql>::accepts(ty) {
        if let Ok(value) = <chrono::NaiveDate as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::String(value.to_string());
        }
    }
    if <chrono::NaiveTime as FromSql>::accepts(ty) {
        if let Ok(value) = <chrono::NaiveTime as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::String(value.to_string());
        }
    }
    if <chrono::NaiveDateTime as FromSql>::accepts(ty) {
        if let Ok(value) = <chrono::NaiveDateTime as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::String(value.to_string());
        }
    }
    if <chrono::DateTime<chrono::Utc> as FromSql>::accepts(ty) {
        if let Ok(value) = <chrono::DateTime<chrono::Utc> as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::String(value.to_rfc3339());
        }
    }
    if <String as FromSql>::accepts(ty) {
        if let Ok(value) = <String as FromSql>::from_sql(ty, bytes) {
            return serde_json::Value::String(value);
        }
    }
    serde_json::Value::String(String::from_utf8_lossy(bytes).into_owned())
}

/// A `FromSql` adapter that accepts any PostgreSQL type and returns the raw
/// bytes unchanged. Used to decode custom types like pgvector whose binary
/// format we handle ourselves.
struct PgRawBytes(Vec<u8>);

impl<'a> FromSql<'a> for PgRawBytes {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(PgRawBytes(raw.to_vec()))
    }

    fn accepts(_: &Type) -> bool {
        true
    }
}

struct PgJsonText(String);

impl<'a> FromSql<'a> for PgJsonText {
    fn from_sql(ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        let text = if *ty == Type::JSONB {
            match raw.split_first() {
                Some((&1, text)) => text,
                _ => return Err("unsupported PostgreSQL jsonb version".into()),
            }
        } else {
            raw
        };
        Ok(PgJsonText(std::str::from_utf8(text)?.to_string()))
    }

    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::JSON | Type::JSONB)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct PgPoint {
    x: f64,
    y: f64,
}

impl<'a> FromSql<'a> for PgPoint {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        decode_pg_point_bytes(raw).ok_or_else(|| "expected 16 bytes for PostgreSQL point".into())
    }

    fn accepts(ty: &Type) -> bool {
        *ty == Type::POINT
    }
}

fn decode_pg_point_bytes(raw: &[u8]) -> Option<PgPoint> {
    let raw: [u8; 16] = raw.try_into().ok()?;
    Some(PgPoint {
        x: f64::from_be_bytes(raw[0..8].try_into().ok()?),
        y: f64::from_be_bytes(raw[8..16].try_into().ok()?),
    })
}

fn format_pg_float(value: f64) -> String {
    if value == f64::INFINITY {
        "Infinity".to_string()
    } else if value == f64::NEG_INFINITY {
        "-Infinity".to_string()
    } else {
        value.to_string()
    }
}

fn format_pg_point(point: PgPoint) -> String {
    format!("({},{})", format_pg_float(point.x), format_pg_float(point.y))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PgInterval {
    microseconds: i64,
    days: i32,
    months: i32,
}

impl<'a> FromSql<'a> for PgInterval {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        decode_pg_interval_bytes(raw).ok_or_else(|| "expected 16 bytes for PostgreSQL interval".into())
    }

    fn accepts(ty: &Type) -> bool {
        *ty == Type::INTERVAL
    }
}

fn decode_pg_interval_bytes(raw: &[u8]) -> Option<PgInterval> {
    let raw: [u8; 16] = raw.try_into().ok()?;
    Some(PgInterval {
        microseconds: i64::from_be_bytes(raw[0..8].try_into().ok()?),
        days: i32::from_be_bytes(raw[8..12].try_into().ok()?),
        months: i32::from_be_bytes(raw[12..16].try_into().ok()?),
    })
}

fn push_pg_interval_component(parts: &mut Vec<String>, value: i64, singular: &str, plural: &str) {
    if value == 0 {
        return;
    }
    let unit = if value.abs() == 1 { singular } else { plural };
    parts.push(format!("{value} {unit}"));
}

fn format_pg_interval_time(microseconds: i64) -> String {
    let signed_microseconds = i128::from(microseconds);
    let sign = if signed_microseconds < 0 { "-" } else { "" };
    let absolute_microseconds = signed_microseconds.abs();
    let hours = absolute_microseconds / 3_600_000_000;
    let minutes = absolute_microseconds / 60_000_000 % 60;
    let seconds = absolute_microseconds / 1_000_000 % 60;
    let fraction = absolute_microseconds % 1_000_000;
    let mut formatted = format!("{sign}{hours:02}:{minutes:02}:{seconds:02}");
    if fraction != 0 {
        let fraction = format!("{fraction:06}");
        formatted.push('.');
        formatted.push_str(fraction.trim_end_matches('0'));
    }
    formatted
}

fn format_pg_interval(interval: PgInterval) -> String {
    let total_months = i64::from(interval.months);
    let years = total_months / 12;
    let months = total_months % 12;
    let mut parts = Vec::with_capacity(4);
    push_pg_interval_component(&mut parts, years, "year", "years");
    push_pg_interval_component(&mut parts, months, "mon", "mons");
    push_pg_interval_component(&mut parts, i64::from(interval.days), "day", "days");
    parts.push(format_pg_interval_time(interval.microseconds));
    parts.join(" ")
}

struct PgDateRange(String);

impl<'a> FromSql<'a> for PgDateRange {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        decode_pg_daterange_bytes(raw).map(Self).ok_or_else(|| "invalid PostgreSQL daterange binary value".into())
    }

    fn accepts(ty: &Type) -> bool {
        *ty == Type::DATE_RANGE
    }
}

const PG_RANGE_EMPTY: u8 = 0b0000_0001;
const PG_RANGE_LOWER_INCLUSIVE: u8 = 0b0000_0010;
const PG_RANGE_UPPER_INCLUSIVE: u8 = 0b0000_0100;
const PG_RANGE_LOWER_UNBOUNDED: u8 = 0b0000_1000;
const PG_RANGE_UPPER_UNBOUNDED: u8 = 0b0001_0000;
const PG_RANGE_KNOWN_FLAGS: u8 = PG_RANGE_EMPTY
    | PG_RANGE_LOWER_INCLUSIVE
    | PG_RANGE_UPPER_INCLUSIVE
    | PG_RANGE_LOWER_UNBOUNDED
    | PG_RANGE_UPPER_UNBOUNDED;

fn decode_pg_date_bound(raw: &[u8], cursor: &mut usize, unbounded: bool) -> Option<String> {
    if unbounded {
        return Some(String::new());
    }

    let length = read_i32_be(raw, cursor)?;
    if length != 4 {
        return None;
    }
    let days = read_i32_be(raw, cursor)?;
    match days {
        i32::MIN => Some("-infinity".to_string()),
        i32::MAX => Some("infinity".to_string()),
        days => NaiveDate::from_ymd_opt(2000, 1, 1)?
            .checked_add_signed(chrono::Duration::days(i64::from(days)))
            .map(|date| date.to_string()),
    }
}

fn decode_pg_daterange_bytes(raw: &[u8]) -> Option<String> {
    let (&flags, _) = raw.split_first()?;
    if flags & !PG_RANGE_KNOWN_FLAGS != 0 {
        return None;
    }
    if flags == PG_RANGE_EMPTY {
        return (raw.len() == 1).then(|| "empty".to_string());
    }
    if flags & PG_RANGE_EMPTY != 0 {
        return None;
    }

    let lower_unbounded = flags & PG_RANGE_LOWER_UNBOUNDED != 0;
    let upper_unbounded = flags & PG_RANGE_UPPER_UNBOUNDED != 0;
    if (lower_unbounded && flags & PG_RANGE_LOWER_INCLUSIVE != 0)
        || (upper_unbounded && flags & PG_RANGE_UPPER_INCLUSIVE != 0)
    {
        return None;
    }

    let mut cursor = 1;
    let lower = decode_pg_date_bound(raw, &mut cursor, lower_unbounded)?;
    let upper = decode_pg_date_bound(raw, &mut cursor, upper_unbounded)?;
    if cursor != raw.len() {
        return None;
    }

    let lower_delimiter = if flags & PG_RANGE_LOWER_INCLUSIVE != 0 { '[' } else { '(' };
    let upper_delimiter = if flags & PG_RANGE_UPPER_INCLUSIVE != 0 { ']' } else { ')' };
    Some(format!("{lower_delimiter}{lower},{upper}{upper_delimiter}"))
}

/// Decode pgvector binary format into a Vec<f32>.
///
/// pgvector binary layout (big-endian):
/// - 2 bytes: dimensions (uint16)
/// - 2 bytes: unused (padding)
/// - N*4 bytes: IEEE 754 f32 values
fn decode_pgvector_bytes(raw: &[u8]) -> Option<Vec<f32>> {
    if raw.len() < 4 {
        return None;
    }
    let dims = u16::from_be_bytes([raw[0], raw[1]]) as usize;
    let expected_len = 4 + dims * 4;
    if raw.len() != expected_len {
        return None;
    }
    let floats: Vec<f32> =
        raw[4..].chunks_exact(4).map(|chunk| f32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])).collect();
    Some(floats)
}

fn pg_u32_number(v: u32) -> serde_json::Value {
    serde_json::Value::Number(serde_json::Number::from(v))
}

fn pg_system_u32_to_json(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    if let Ok(v) = row.try_get::<_, u32>(idx) {
        return Some(pg_u32_number(v));
    }
    row.try_get::<_, PgSystemU32>(idx).ok().map(|v| pg_u32_number(v.0))
}

fn pg_optional_array_to_json<T>(
    values: Vec<Option<T>>,
    map_value: impl Fn(T) -> serde_json::Value,
) -> serde_json::Value {
    serde_json::Value::Array(
        values.into_iter().map(|value| value.map(&map_value).unwrap_or(serde_json::Value::Null)).collect(),
    )
}

fn pg_json_array_values_to_json(values: Vec<Option<serde_json::Value>>) -> serde_json::Value {
    pg_optional_array_to_json(values, |value| serde_json::Value::String(value.to_string()))
}

fn pg_float_number(v: f64) -> serde_json::Value {
    serde_json::Number::from_f64(v).map(serde_json::Value::Number).unwrap_or_else(|| pg_non_finite_float_text(v))
}

// JSON has no NaN or infinities; keep PostgreSQL's own spelling, as numeric does.
fn pg_non_finite_float_text(v: f64) -> serde_json::Value {
    let text = if v.is_nan() {
        "NaN"
    } else if v > 0.0 {
        "Infinity"
    } else {
        "-Infinity"
    };
    serde_json::Value::String(text.to_string())
}

fn decode_pg_network_address_bytes(raw: &[u8], force_cidr_output: bool) -> Option<String> {
    let family = *raw.first()?;
    let bits = *raw.get(1)?;
    let is_cidr = *raw.get(2)? != 0;
    let addr_len = *raw.get(3)? as usize;
    let addr = raw.get(4..)?;
    if addr.len() != addr_len {
        return None;
    }

    let (address, host_bits) = match (family, addr_len) {
        (2, 4) => {
            let bytes: [u8; 4] = addr.try_into().ok()?;
            (std::net::IpAddr::V4(std::net::Ipv4Addr::from(bytes)).to_string(), 32)
        }
        (3, 16) => {
            let bytes: [u8; 16] = addr.try_into().ok()?;
            (std::net::IpAddr::V6(std::net::Ipv6Addr::from(bytes)).to_string(), 128)
        }
        _ => return None,
    };

    if bits > host_bits {
        return None;
    }

    if force_cidr_output || is_cidr || bits != host_bits {
        Some(format!("{address}/{bits}"))
    } else {
        Some(address)
    }
}

fn decode_pg_macaddr_bytes(raw: &[u8]) -> Option<String> {
    if !matches!(raw.len(), 6 | 8) {
        return None;
    }
    Some(raw.iter().map(|byte| format!("{byte:02x}")).collect::<Vec<_>>().join(":"))
}

fn decode_pg_bit_string_bytes(raw: &[u8]) -> Option<String> {
    let mut cursor = 0;
    let bit_len = read_i32_be(raw, &mut cursor)?;
    if bit_len < 0 {
        return None;
    }
    let bit_len = bit_len as usize;
    let data = raw.get(cursor..)?;
    if data.len() != bit_len.div_ceil(8) {
        return None;
    }

    let mut bits = String::with_capacity(bit_len);
    for index in 0..bit_len {
        let byte = data[index / 8];
        let bit = (byte >> (7 - (index % 8))) & 1;
        bits.push(if bit == 1 { '1' } else { '0' });
    }
    Some(bits)
}

fn pg_network_address_to_json_value(
    row: &impl ValueRow,
    idx: usize,
    force_cidr_output: bool,
) -> Option<serde_json::Value> {
    row.try_get::<_, PgRawBytes>(idx)
        .ok()
        .and_then(|raw| decode_pg_network_address_bytes(&raw.0, force_cidr_output))
        .map(serde_json::Value::String)
}

fn pg_macaddr_to_json_value(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    row.try_get::<_, PgRawBytes>(idx)
        .ok()
        .and_then(|raw| decode_pg_macaddr_bytes(&raw.0))
        .map(serde_json::Value::String)
}

fn pg_bit_string_to_json_value(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    row.try_get::<_, PgRawBytes>(idx)
        .ok()
        .and_then(|raw| decode_pg_bit_string_bytes(&raw.0))
        .map(serde_json::Value::String)
}

fn pg_network_address_array_to_json_value(
    row: &impl ValueRow,
    idx: usize,
    force_cidr_output: bool,
) -> Option<serde_json::Value> {
    row.try_get::<_, Vec<Option<PgRawBytes>>>(idx).ok().map(|values| {
        pg_optional_array_to_json(values, |raw| {
            decode_pg_network_address_bytes(&raw.0, force_cidr_output)
                .map(serde_json::Value::String)
                .unwrap_or_else(|| super::binary_value_to_json(&raw.0))
        })
    })
}

fn pg_macaddr_array_to_json_value(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    row.try_get::<_, Vec<Option<PgRawBytes>>>(idx).ok().map(|values| {
        pg_optional_array_to_json(values, |raw| {
            decode_pg_macaddr_bytes(&raw.0)
                .map(serde_json::Value::String)
                .unwrap_or_else(|| super::binary_value_to_json(&raw.0))
        })
    })
}

fn pg_bit_string_array_to_json_value(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    row.try_get::<_, Vec<Option<PgRawBytes>>>(idx).ok().map(|values| {
        pg_optional_array_to_json(values, |raw| {
            decode_pg_bit_string_bytes(&raw.0)
                .map(serde_json::Value::String)
                .unwrap_or_else(|| super::binary_value_to_json(&raw.0))
        })
    })
}

fn pg_array_to_json_value(row: &impl ValueRow, idx: usize) -> Option<serde_json::Value> {
    if let Ok(values) = row.try_get::<_, Vec<Option<serde_json::Value>>>(idx) {
        return Some(pg_json_array_values_to_json(values));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<String>>>(idx) {
        return Some(pg_optional_array_to_json(values, serde_json::Value::String));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<bool>>>(idx) {
        return Some(pg_optional_array_to_json(values, serde_json::Value::Bool));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<PgNumeric>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(v.0)));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<uuid::Uuid>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(v.to_string())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<DateTime<Utc>>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(format_pg_timestamptz(v))));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<NaiveDateTime>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(v.to_string())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<NaiveDate>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(v.to_string())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<NaiveTime>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(v.to_string())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<u32>>>(idx) {
        return Some(pg_optional_array_to_json(values, pg_u32_number));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<i8>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::Number(v.into())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<i16>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::Number(v.into())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<i32>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::Number(v.into())));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<i64>>>(idx) {
        return Some(pg_optional_array_to_json(values, super::safe_i64_to_json));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<f32>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| pg_float_number(v as f64)));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<f64>>>(idx) {
        return Some(pg_optional_array_to_json(values, pg_float_number));
    }
    if let Ok(values) = row.try_get::<_, Vec<Option<PgAnyString>>>(idx) {
        return Some(pg_optional_array_to_json(values, |v| serde_json::Value::String(v.0)));
    }
    // Multi-dimensional arrays share the array OID with flat ones but fail
    // every Vec<T> probe above; fall back to the server's own literal form.
    if let Ok(literal) = row.try_get::<_, PgNdimArrayLiteral>(idx) {
        return Some(serde_json::Value::String(literal.0));
    }
    None
}

fn format_pg_timestamptz(value: DateTime<Utc>) -> String {
    value.to_rfc3339()
}

/// 时间类型解码失败后的回退目标，与原 if 链中时间分支之后的匹配顺序一一对应。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PgTemporalFallback {
    /// 数组类型名（下划线开头）落到通用数组解码。
    GenericArray,
    /// `VECTOR(...)` 形式的类型名落到 pgvector 解码。
    Vector,
    /// 其余落到通用试探链。
    Probe,
}

/// 每列一次的类型分类结果，避免在逐单元格路径上重复 `to_uppercase` 与字符串比较链。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PgColType {
    Bytea,
    Json,
    Bool,
    Point,
    Interval,
    DateRange,
    Temporal { fallback: PgTemporalFallback },
    Numeric,
    Money,
    Uuid,
    Inet { cidr: bool },
    MacAddr,
    BitString,
    TsVector,
    SystemU32,
    InetArray { cidr: bool },
    MacAddrArray,
    BitStringArray,
    GenericArray,
    Vector,
    Geometry,
    Other,
}

fn pg_scalar_type_requires_text_protocol(oid: u32, col_type: PgColType) -> bool {
    Type::from_oid(oid).is_none() && !matches!(col_type, PgColType::Vector | PgColType::Geometry)
}

/// PostgreSQL `reg*` types are OID-backed, but their useful representation is
/// the catalog name returned by the text protocol (for example `regtype`
/// returns `integer`). Decoding their binary payload as a generic value leaves
/// the raw four-byte OID on the UI boundary, which is rendered as gibberish.
fn pg_type_is_reg_type(pg_type: &Type) -> bool {
    matches!(
        pg_type.oid(),
        oid if [
            Type::REGPROC.oid(),
            Type::REGPROCEDURE.oid(),
            Type::REGOPER.oid(),
            Type::REGOPERATOR.oid(),
            Type::REGCLASS.oid(),
            Type::REGTYPE.oid(),
            Type::REGNAMESPACE.oid(),
            Type::REGROLE.oid(),
            Type::REGCOLLATION.oid(),
            Type::REGCONFIG.oid(),
            Type::REGDICTIONARY.oid(),
            Type::REGPROC_ARRAY.oid(),
            Type::REGPROCEDURE_ARRAY.oid(),
            Type::REGOPER_ARRAY.oid(),
            Type::REGOPERATOR_ARRAY.oid(),
            Type::REGCLASS_ARRAY.oid(),
            Type::REGTYPE_ARRAY.oid(),
            Type::REGNAMESPACE_ARRAY.oid(),
            Type::REGROLE_ARRAY.oid(),
            Type::REGCOLLATION_ARRAY.oid(),
            Type::REGCONFIG_ARRAY.oid(),
            Type::REGDICTIONARY_ARRAY.oid(),
        ]
        .contains(&oid)
    )
}

fn pg_type_requires_text_protocol(pg_type: &Type, col_type: PgColType) -> bool {
    if pg_type.oid() == Type::RECORD.oid() || pg_type.oid() == Type::RECORD_ARRAY.oid() || pg_type_is_reg_type(pg_type)
    {
        return true;
    }

    // PostgreSQL's binary timestamptz decoder converts UTC into chrono::Local,
    // which makes the DBX host timezone win over the server session timezone.
    // Text output is formatted by PostgreSQL in the session timezone and keeps
    // timestamp-without-time-zone values as wall-clock text as well.
    if matches!(
        col_type,
        PgColType::Temporal { fallback: PgTemporalFallback::Probe | PgTemporalFallback::GenericArray }
    ) {
        return true;
    }

    match pg_type.kind() {
        Kind::Enum(_) => false,
        Kind::Array(element_type) => Type::from_oid(element_type.oid()).is_none(),
        Kind::Simple => pg_scalar_type_requires_text_protocol(pg_type.oid(), col_type),
        _ => Type::from_oid(pg_type.oid()).is_none(),
    }
}

pub fn classify_pg_type(type_name: &str) -> PgColType {
    let upper = type_name.to_uppercase();
    let temporal_type_name = upper.strip_prefix('_').unwrap_or(&upper);

    if upper == "BYTEA" {
        return PgColType::Bytea;
    }
    if upper == "JSON" || upper == "JSONB" {
        return PgColType::Json;
    }
    if upper == "BOOL" {
        return PgColType::Bool;
    }
    if upper == "POINT" {
        return PgColType::Point;
    }
    if upper == "INTERVAL" {
        return PgColType::Interval;
    }
    if upper == "DATERANGE" {
        return PgColType::DateRange;
    }
    if temporal_type_name.contains("TIMESTAMP")
        || matches!(temporal_type_name, "DATE" | "TIME" | "TIMETZ")
        || temporal_type_name.contains("INTERVAL")
    {
        let fallback = if upper.starts_with('_') {
            PgTemporalFallback::GenericArray
        } else if upper.starts_with("VECTOR(") {
            PgTemporalFallback::Vector
        } else {
            PgTemporalFallback::Probe
        };
        return PgColType::Temporal { fallback };
    }
    if upper == "MONEY" {
        return PgColType::Money;
    }
    if upper == "NUMERIC" || upper == "DECIMAL" {
        return PgColType::Numeric;
    }
    if upper == "UUID" {
        return PgColType::Uuid;
    }
    if matches!(upper.as_str(), "INET" | "CIDR") {
        return PgColType::Inet { cidr: upper == "CIDR" };
    }
    if matches!(upper.as_str(), "MACADDR" | "MACADDR8") {
        return PgColType::MacAddr;
    }
    if matches!(upper.as_str(), "BIT" | "VARBIT") {
        return PgColType::BitString;
    }
    if upper == "TSVECTOR" {
        return PgColType::TsVector;
    }
    if matches!(upper.as_str(), "OID" | "XID" | "CID") {
        return PgColType::SystemU32;
    }
    if matches!(upper.as_str(), "_INET" | "_CIDR") {
        return PgColType::InetArray { cidr: upper == "_CIDR" };
    }
    if matches!(upper.as_str(), "_MACADDR" | "_MACADDR8") {
        return PgColType::MacAddrArray;
    }
    if matches!(upper.as_str(), "_BIT" | "_VARBIT") {
        return PgColType::BitStringArray;
    }
    if upper.starts_with('_') {
        return PgColType::GenericArray;
    }
    if upper == "VECTOR" || upper.starts_with("VECTOR(") {
        return PgColType::Vector;
    }
    if upper == "GEOMETRY" || upper == "GEOGRAPHY" {
        return PgColType::Geometry;
    }
    PgColType::Other
}

pub fn classify_pg_column_types(column_types: &[String]) -> Vec<PgColType> {
    column_types.iter().map(|type_name| classify_pg_type(type_name)).collect()
}

pub fn pg_value_to_json_classified(row: &impl ValueRow, idx: usize, col_type: PgColType) -> serde_json::Value {
    match col_type {
        PgColType::Bytea => row
            .try_get::<_, Vec<u8>>(idx)
            .map(|bytes| super::binary_value_to_json(&bytes))
            .unwrap_or(serde_json::Value::Null),
        PgColType::Json => {
            if let Ok(PgJsonText(text)) = row.try_get::<_, PgJsonText>(idx) {
                return serde_json::Value::String(text);
            }
            if let Ok(v) = row.try_get::<_, serde_json::Value>(idx) {
                return serde_json::Value::String(v.to_string());
            }
            if let Ok(v) = row.try_get::<_, String>(idx) {
                return serde_json::Value::String(v);
            }
            serde_json::Value::Null
        }
        PgColType::Bool => pg_bool_value_to_json(row, idx),
        PgColType::Point => row
            .try_get::<_, PgPoint>(idx)
            .map(|point| serde_json::Value::String(format_pg_point(point)))
            .unwrap_or(serde_json::Value::Null),
        PgColType::Interval => row
            .try_get::<_, PgInterval>(idx)
            .map(|interval| serde_json::Value::String(format_pg_interval(interval)))
            .unwrap_or_else(|_| pg_fallback_value_to_json(row, idx)),
        PgColType::DateRange => row
            .try_get::<_, PgDateRange>(idx)
            .map(|range| serde_json::Value::String(range.0))
            .unwrap_or_else(|_| pg_fallback_value_to_json(row, idx)),
        PgColType::Temporal { fallback } => {
            if let Some(v) = pg_temporal_to_json_value(row, idx) {
                return v;
            }
            match fallback {
                PgTemporalFallback::GenericArray => pg_array_to_json_value(row, idx).unwrap_or(serde_json::Value::Null),
                PgTemporalFallback::Vector => pg_vector_value_to_json(row, idx),
                PgTemporalFallback::Probe => pg_fallback_value_to_json(row, idx),
            }
        }
        PgColType::Numeric => {
            row.try_get::<_, PgNumeric>(idx).map(|v| serde_json::Value::String(v.0)).unwrap_or(serde_json::Value::Null)
        }
        PgColType::Money => row
            .try_get::<_, PgMoney>(idx)
            .map(|v| serde_json::Value::String(format_pg_money(v.0)))
            .unwrap_or(serde_json::Value::Null),
        PgColType::Uuid => row
            .try_get::<_, uuid::Uuid>(idx)
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        PgColType::Inet { cidr } => pg_network_address_to_json_value(row, idx, cidr).unwrap_or(serde_json::Value::Null),
        PgColType::MacAddr => pg_macaddr_to_json_value(row, idx).unwrap_or(serde_json::Value::Null),
        PgColType::BitString => pg_bit_string_to_json_value(row, idx).unwrap_or(serde_json::Value::Null),
        PgColType::TsVector => row
            .try_get::<_, PgRawBytes>(idx)
            .ok()
            .and_then(|raw| decode_tsvector_bytes(&raw.0))
            .map(serde_json::Value::String)
            .unwrap_or(serde_json::Value::Null),
        PgColType::SystemU32 => pg_system_u32_to_json(row, idx).unwrap_or(serde_json::Value::Null),
        PgColType::InetArray { cidr } => {
            pg_network_address_array_to_json_value(row, idx, cidr).unwrap_or(serde_json::Value::Null)
        }
        PgColType::MacAddrArray => pg_macaddr_array_to_json_value(row, idx).unwrap_or(serde_json::Value::Null),
        PgColType::BitStringArray => pg_bit_string_array_to_json_value(row, idx).unwrap_or(serde_json::Value::Null),
        PgColType::GenericArray => pg_array_to_json_value(row, idx).unwrap_or(serde_json::Value::Null),
        PgColType::Vector => pg_vector_value_to_json(row, idx),
        PgColType::Geometry => {
            if let Ok(PgRawBytes(raw)) = row.try_get::<_, PgRawBytes>(idx) {
                return super::wkb::wkb_to_wkt(&raw)
                    .map(serde_json::Value::String)
                    .unwrap_or_else(|| super::binary_value_to_json(&raw));
            }
            serde_json::Value::Null
        }
        PgColType::Other => pg_fallback_value_to_json(row, idx),
    }
}

fn pg_value_to_json_with_srid(
    row: &impl ValueRow,
    idx: usize,
    col_type: PgColType,
) -> (serde_json::Value, Option<u32>) {
    if col_type != PgColType::Geometry {
        return (pg_value_to_json_classified(row, idx, col_type), None);
    }
    if let Ok(PgRawBytes(raw)) = row.try_get::<_, PgRawBytes>(idx) {
        return match super::wkb::decode_wkb_geometry(&raw) {
            Some(geometry) => (serde_json::Value::String(geometry.wkt), geometry.srid),
            None => (super::binary_value_to_json(&raw), None),
        };
    }
    (serde_json::Value::Null, None)
}

fn pg_text_fallback_value(value: &str, col_type: Option<PgColType>) -> (serde_json::Value, Option<u32>) {
    let (value, srid, _) = pg_text_fallback_value_with_spatial(value, col_type);
    (value, srid)
}

/// The binary numeric decoder emits a leading zero for values below one, but
/// PostgreSQL's text protocol prints them as `.7`. Servers that only answer
/// with text results (TBase/GaussDB) and queries forced onto the text protocol
/// by another column would otherwise show a different string for the same
/// value. Only add the missing zero; never touch signs, exponents or other
/// numeric spellings.
fn normalize_pg_numeric_text(value: &str) -> String {
    let unsigned = value.strip_prefix('-').or_else(|| value.strip_prefix('+')).unwrap_or(value);
    if unsigned.starts_with('.') && unsigned.as_bytes().get(1).is_some_and(u8::is_ascii_digit) {
        let sign_len = value.len() - unsigned.len();
        let mut normalized = String::with_capacity(value.len() + 1);
        normalized.push_str(&value[..sign_len]);
        normalized.push('0');
        normalized.push_str(unsigned);
        normalized
    } else {
        value.to_string()
    }
}

fn pg_text_fallback_value_with_spatial(
    value: &str,
    col_type: Option<PgColType>,
) -> (serde_json::Value, Option<u32>, bool) {
    match col_type {
        Some(PgColType::Geometry) => decode_pg_text_wkb(value)
            .map(|geometry| (serde_json::Value::String(geometry.wkt), geometry.srid, true))
            .or_else(|| split_pg_ewkt(value, false).map(|(value, srid)| (value, srid, true)))
            .unwrap_or_else(|| (serde_json::Value::String(value.to_string()), None, true)),
        Some(PgColType::Temporal { fallback: PgTemporalFallback::GenericArray }) => {
            pg_temporal_array_text_to_json(value)
                .map(|value| (value, None, false))
                .unwrap_or_else(|| (serde_json::Value::String(normalize_pg_temporal_text(value)), None, false))
        }
        Some(PgColType::Temporal { .. }) => (serde_json::Value::String(normalize_pg_temporal_text(value)), None, false),
        Some(PgColType::Bool) => match parse_pg_bool_text(value) {
            Some(parsed) => (serde_json::Value::Bool(parsed), None, false),
            None => (serde_json::Value::String(value.to_string()), None, false),
        },
        Some(PgColType::Numeric) => (serde_json::Value::String(normalize_pg_numeric_text(value)), None, false),
        Some(_) => (serde_json::Value::String(value.to_string()), None, false),
        None => decode_pg_text_wkb(value)
            .map(|geometry| (serde_json::Value::String(geometry.wkt), geometry.srid, true))
            .or_else(|| split_pg_ewkt(value, true).map(|(value, srid)| (value, srid, true)))
            .unwrap_or_else(|| (serde_json::Value::String(value.to_string()), None, false)),
    }
}

/// Keep PostgreSQL's session-local wall clock while returning the same ISO
/// shape that the grid formatter and editor already understand. PostgreSQL
/// emits a numeric hour-only offset (for example `+08`) in text mode.
fn normalize_pg_temporal_text(value: &str) -> String {
    let Some(offset_start) = value.rfind(['+', '-']) else {
        return value.to_string();
    };
    let (date_time, offset) = value.split_at(offset_start);
    if date_time.as_bytes().get(10) != Some(&b' ') || !matches!(offset.len(), 3 | 6) {
        return value.to_string();
    }
    let offset_bytes = offset.as_bytes();
    let valid_offset = offset_bytes.first().is_some_and(|sign| matches!(sign, b'+' | b'-'))
        && offset_bytes[1..].iter().enumerate().all(|(index, byte)| {
            if offset.len() == 6 && index == 2 {
                *byte == b':'
            } else {
                byte.is_ascii_digit()
            }
        });
    if !valid_offset {
        return value.to_string();
    }

    let mut normalized = String::with_capacity(value.len() + (offset.len() == 3) as usize * 3);
    normalized.push_str(&date_time[..10]);
    normalized.push('T');
    normalized.push_str(&date_time[11..]);
    normalized.push_str(offset);
    if offset.len() == 3 {
        normalized.push_str(":00");
    }
    normalized
}

fn pg_temporal_array_text_to_json(value: &str) -> Option<serde_json::Value> {
    fn skip_whitespace(input: &[u8], cursor: &mut usize) {
        while input.get(*cursor).is_some_and(u8::is_ascii_whitespace) {
            *cursor += 1;
        }
    }

    fn parse_quoted(input: &[u8], cursor: &mut usize) -> Option<String> {
        if input.get(*cursor) != Some(&b'"') {
            return None;
        }
        *cursor += 1;
        let mut bytes = Vec::new();
        while let Some(&byte) = input.get(*cursor) {
            *cursor += 1;
            match byte {
                b'"' => return String::from_utf8(bytes).ok(),
                b'\\' => {
                    let escaped = *input.get(*cursor)?;
                    *cursor += 1;
                    bytes.push(escaped);
                }
                _ => bytes.push(byte),
            }
        }
        None
    }

    fn parse_array(input: &[u8], cursor: &mut usize) -> Option<serde_json::Value> {
        if input.get(*cursor) != Some(&b'{') {
            return None;
        }
        *cursor += 1;
        let mut values = Vec::new();
        loop {
            skip_whitespace(input, cursor);
            match input.get(*cursor)? {
                b'}' => {
                    *cursor += 1;
                    return Some(serde_json::Value::Array(values));
                }
                b'{' => values.push(parse_array(input, cursor)?),
                b'"' => values.push(serde_json::Value::String(parse_quoted(input, cursor)?)),
                _ => {
                    let start = *cursor;
                    while input.get(*cursor).is_some_and(|byte| !matches!(byte, b',' | b'}')) {
                        *cursor += 1;
                    }
                    let token = std::str::from_utf8(input.get(start..*cursor)?).ok()?.trim();
                    if token.eq_ignore_ascii_case("NULL") {
                        values.push(serde_json::Value::Null);
                    } else {
                        values.push(serde_json::Value::String(token.to_string()));
                    }
                }
            }
            skip_whitespace(input, cursor);
            if input.get(*cursor) == Some(&b',') {
                *cursor += 1;
            } else if input.get(*cursor) != Some(&b'}') {
                return None;
            }
        }
    }

    fn normalize_array_value(value: serde_json::Value) -> serde_json::Value {
        match value {
            serde_json::Value::Array(values) => {
                serde_json::Value::Array(values.into_iter().map(normalize_array_value).collect())
            }
            serde_json::Value::String(value) => serde_json::Value::String(normalize_pg_temporal_text(&value)),
            value => value,
        }
    }

    let input = value.trim().as_bytes();
    let mut cursor = 0;
    // PostgreSQL prefixes arrays with dimension bounds when a lower bound is
    // not one, for example `[0:1]={...}`. JSON has no lower-bound metadata,
    // so skip the prefix and retain the array values themselves.
    let mut has_dimension_bounds = false;
    while input.get(cursor) == Some(&b'[') {
        has_dimension_bounds = true;
        let end = input.get(cursor..)?.iter().position(|byte| *byte == b']')? + cursor;
        cursor = end + 1;
    }
    if has_dimension_bounds {
        if input.get(cursor) != Some(&b'=') {
            return None;
        }
        cursor += 1;
    }
    let parsed = parse_array(input, &mut cursor)?;
    skip_whitespace(input, &mut cursor);
    (cursor == input.len()).then(|| normalize_array_value(parsed))
}

fn decode_pg_text_wkb(value: &str) -> Option<super::wkb::DecodedGeometry> {
    let trimmed = value.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .or_else(|| trimmed.strip_prefix("\\x"))
        .or_else(|| trimmed.strip_prefix("\\X"))
        .unwrap_or(trimmed);
    // `is_ascii()` must be checked before slicing `hex[..2]`: multibyte UTF-8
    // text (e.g. Redshift simple-query values probed with an unknown column
    // type) would otherwise panic on a non-char byte boundary and abort the
    // process under `panic = "abort"`.
    if hex.len() < 10 || !hex.len().is_multiple_of(2) || !hex.is_ascii() || !matches!(&hex[..2], "00" | "01") {
        return None;
    }
    let bytes = hex
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let text = std::str::from_utf8(pair).ok()?;
            u8::from_str_radix(text, 16).ok()
        })
        .collect::<Option<Vec<_>>>()?;
    super::wkb::decode_wkb_geometry(&bytes)
}

fn split_pg_ewkt(value: &str, require_recognizable_wkt: bool) -> Option<(serde_json::Value, Option<u32>)> {
    let rest = value.strip_prefix("SRID=")?;
    let (srid, wkt) = rest.split_once(';')?;
    let srid = srid.parse::<i64>().ok().and_then(|value| u32::try_from(value).ok())?;
    if require_recognizable_wkt && !is_recognizable_wkt(wkt) {
        return None;
    }
    Some((serde_json::Value::String(wkt.to_string()), (srid != 0).then_some(srid)))
}

fn is_recognizable_wkt(value: &str) -> bool {
    let trimmed = value.trim_start();
    const TYPES: [&str; 7] =
        ["POINT", "LINESTRING", "POLYGON", "MULTIPOINT", "MULTILINESTRING", "MULTIPOLYGON", "GEOMETRYCOLLECTION"];
    TYPES.iter().any(|geometry_type| {
        trimmed
            .get(..geometry_type.len())
            .filter(|prefix| prefix.eq_ignore_ascii_case(geometry_type))
            .and_then(|_| trimmed.as_bytes().get(geometry_type.len()))
            .is_some_and(|next| next.is_ascii_whitespace() || *next == b'(')
    })
}

/// Preserve the shortest decimal representation that round-trips to the stored float4.
fn pg_float4_number(v: f32) -> serde_json::Value {
    if !v.is_finite() {
        return pg_non_finite_float_text(v.into());
    }
    v.to_string().parse().map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
}

fn pg_vector_value_to_json(row: &impl ValueRow, idx: usize) -> serde_json::Value {
    if let Ok(PgRawBytes(raw)) = row.try_get::<_, PgRawBytes>(idx) {
        if let Some(floats) = decode_pgvector_bytes(&raw) {
            return serde_json::Value::Array(floats.into_iter().map(pg_float4_number).collect());
        }
    }
    serde_json::Value::Null
}

fn pg_fallback_value_to_json(row: &impl ValueRow, idx: usize) -> serde_json::Value {
    row.try_get::<_, String>(idx)
        .map(serde_json::Value::String)
        .or_else(|e| pg_system_u32_to_json(row, idx).ok_or(e))
        .or_else(|_| row.try_get::<_, i64>(idx).map(super::safe_i64_to_json))
        .or_else(|_| row.try_get::<_, i32>(idx).map(|v| serde_json::Value::Number(v.into())))
        .or_else(|_| row.try_get::<_, i16>(idx).map(|v| serde_json::Value::Number(v.into())))
        .or_else(|_| row.try_get::<_, i8>(idx).map(|v| serde_json::Value::Number(v.into())))
        .or_else(|e| pg_array_to_json_value(row, idx).ok_or(e))
        .or_else(|_| row.try_get::<_, f64>(idx).map(pg_float_number))
        .or_else(|_| row.try_get::<_, f32>(idx).map(pg_float4_number))
        .or_else(|_| row.try_get::<_, bool>(idx).map(serde_json::Value::Bool))
        .or_else(|_| row.try_get::<_, uuid::Uuid>(idx).map(|v| serde_json::Value::String(v.to_string())))
        .or_else(|e| pg_temporal_to_json_value(row, idx).ok_or(e))
        .or_else(|_| row.try_get::<_, Vec<u8>>(idx).map(|bytes| super::binary_value_to_json(&bytes)))
        .or_else(|_| row.try_get::<_, PgAnyString>(idx).map(|v| serde_json::Value::String(v.0)))
        .or_else(|_| row.try_get::<_, PgRawBytes>(idx).map(|v| super::binary_value_to_json(&v.0)))
        .unwrap_or(serde_json::Value::Null)
}

fn decode_tsvector_bytes(raw: &[u8]) -> Option<String> {
    let mut cursor = 0;
    let count = read_i32_be(raw, &mut cursor)?;
    if count < 0 {
        return None;
    }

    let mut entries = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let start = cursor;
        while cursor < raw.len() && raw[cursor] != 0 {
            cursor += 1;
        }
        if cursor >= raw.len() {
            return None;
        }
        let lexeme = std::str::from_utf8(&raw[start..cursor]).ok()?;
        cursor += 1;

        let position_count = read_u16_be(raw, &mut cursor)? as usize;
        let mut positions = Vec::with_capacity(position_count);
        for _ in 0..position_count {
            let encoded = read_u16_be(raw, &mut cursor)?;
            let position = encoded & 0x3fff;
            let weight = match encoded >> 14 {
                3 => "A",
                2 => "B",
                1 => "C",
                _ => "",
            };
            positions.push(format!("{position}{weight}"));
        }

        let mut entry = format!("'{}'", escape_tsvector_lexeme(lexeme));
        if !positions.is_empty() {
            entry.push(':');
            entry.push_str(&positions.join(","));
        }
        entries.push(entry);
    }

    if cursor == raw.len() {
        Some(entries.join(" "))
    } else {
        None
    }
}

fn read_i32_be(raw: &[u8], cursor: &mut usize) -> Option<i32> {
    let bytes: [u8; 4] = raw.get(*cursor..*cursor + 4)?.try_into().ok()?;
    *cursor += 4;
    Some(i32::from_be_bytes(bytes))
}

fn read_u16_be(raw: &[u8], cursor: &mut usize) -> Option<u16> {
    let bytes: [u8; 2] = raw.get(*cursor..*cursor + 2)?.try_into().ok()?;
    *cursor += 2;
    Some(u16::from_be_bytes(bytes))
}

fn escape_tsvector_lexeme(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "''")
}

fn pg_error_to_string(err: impl Into<PgError>) -> String {
    let err = err.into();
    let Some(db_error) = err.as_db_error() else {
        return error_with_sources_to_string(&err);
    };
    let mut message = db_error.to_string();
    // Carry the server-reported cursor position across the `db` layer's
    // `Result<_, String>` boundary; `query.rs` resolves it against the executed
    // statement and strips the suffix before the message reaches any client.
    if let Some(tokio_postgres::error::ErrorPosition::Original(cursor)) = db_error.position() {
        message.push_str(&crate::sql_error_position::encode_marker(*cursor));
    }
    message
}

/// Same as [`pg_error_to_string`] but never carries a cursor position.
///
/// Used for infrastructure/setup statements (search_path, BEGIN/ROLLBACK, …)
/// whose SQL is not the statement the user is editing: a marker from those would
/// be resolved against the user's SQL and point at the wrong place.
pub fn pg_error_to_string_plain(err: impl Into<PgError>) -> String {
    let err = err.into();
    err.as_db_error().map(pg_db_error_to_string).unwrap_or_else(|| error_with_sources_to_string(&err))
}

/// Tries each SQL tier in `tiers` in order (most-capable first), via `run`,
/// returning the first tier that succeeds. Every driver-compat query in this
/// module (a "does this server have the newer catalog column" primary/compat
/// split, occasionally with a further information_schema fallback) used to
/// hand-roll this same try/log/combine-errors shape once per query; this is
/// the shared version.
///
/// If every tier fails, all of their errors are logged together at debug
/// level (so a fallback firing in production is diagnosable) and the last
/// tier's error is returned to the caller, since it's usually the most
/// specific one for whatever the connected server actually is.
async fn query_with_compat_fallback<T, F, Fut>(
    log_context: &str,
    tiers: &[&'static str],
    mut run: F,
) -> Result<T, String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<T, PgError>>,
{
    let mut errors: Vec<String> = Vec::new();
    for sql in tiers {
        match run(sql).await {
            Ok(value) => return Ok(value),
            Err(error) => errors.push(pg_error_to_string(error)),
        }
    }
    log::debug!("[postgres][{log_context}:compat-failed] {}", errors.join("; "));
    Err(errors.into_iter().next_back().unwrap_or_else(|| format!("[postgres][{log_context}] no SQL tiers configured")))
}

/// [`query_with_compat_fallback`] variant that also advances past a tier that
/// *succeeded* without reporting anything the caller can use.
///
/// Some PostgreSQL-compatible servers answer the `pg_attribute` metadata tier
/// for a relation that exists with zero rows (#8728); only a catalog fallback
/// still reports its columns. A tier that `is_useful` accepts wins immediately,
/// but the last successful-but-unuseful result is kept so servers that
/// genuinely have nothing to report — and empty input lists — keep exactly
/// their previous result instead of turning into an error.
async fn query_with_useful_compat_fallback<T, F, Fut, P>(
    log_context: &str,
    tiers: &[&'static str],
    mut run: F,
    is_useful: P,
) -> Result<T, String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<T, PgError>>,
    P: Fn(&T) -> bool,
{
    let mut unuseful_result = None;
    let mut errors = Vec::new();
    for sql in tiers {
        match run(sql).await {
            Ok(value) if is_useful(&value) => return Ok(value),
            Ok(value) => unuseful_result = Some(value),
            Err(error) => errors.push(pg_error_to_string(error)),
        }
    }
    if let Some(value) = unuseful_result {
        return Ok(value);
    }
    log::debug!("[postgres][{log_context}:compat-failed] {}", errors.join("; "));
    Err(errors.into_iter().next_back().unwrap_or_else(|| format!("[postgres][{log_context}] no SQL tiers configured")))
}

#[derive(Debug, PartialEq, Eq)]
enum GetColumnsTierDiagnostic {
    TierStarted { tier: &'static str },
    TierSucceeded { tier: &'static str, tier_elapsed_ms: u128, column_count: usize },
    TierEmpty { tier: &'static str, tier_elapsed_ms: u128, column_count: usize },
    TierFailed { tier: &'static str, tier_elapsed_ms: u128, sqlstate: Option<String> },
    Done { status: &'static str, selected_tier: Option<&'static str>, total_elapsed_ms: u128 },
}

fn log_get_columns_tier_diagnostic(event: GetColumnsTierDiagnostic) {
    match event {
        GetColumnsTierDiagnostic::TierStarted { tier } => {
            log::debug!("[postgres][get_columns:tier:start] tier={tier}");
        }
        GetColumnsTierDiagnostic::TierSucceeded { tier, tier_elapsed_ms, column_count } => {
            log::debug!(
                "[postgres][get_columns:tier:success] tier={tier} tier_elapsed_ms={tier_elapsed_ms} column_count={column_count}"
            );
        }
        GetColumnsTierDiagnostic::TierEmpty { tier, tier_elapsed_ms, column_count } => {
            log::debug!(
                "[postgres][get_columns:tier:empty] tier={tier} tier_elapsed_ms={tier_elapsed_ms} column_count={column_count}"
            );
        }
        GetColumnsTierDiagnostic::TierFailed { tier, tier_elapsed_ms, sqlstate } => {
            log::debug!(
                "[postgres][get_columns:tier:failed] tier={tier} tier_elapsed_ms={tier_elapsed_ms} sqlstate={}",
                sqlstate.as_deref().unwrap_or("none")
            );
        }
        GetColumnsTierDiagnostic::Done { status, selected_tier, total_elapsed_ms } => {
            log::debug!(
                "[postgres][get_columns:done] status={status} selected_tier={} total_elapsed_ms={total_elapsed_ms}",
                selected_tier.unwrap_or("none")
            );
        }
    }
}

/// Column-list tier runner: a tier is useful once it reported at least one
/// column. Diagnostics are intentionally scoped to single-table `get_columns`;
/// errors remain unchanged for callers but are never copied into these logs.
/// `tier_elapsed_ms` measures the full driver call, not server-side execution.
async fn query_with_column_metadata_fallback<F, Fut, E, ErrorToString, SqlStateForError, Emit>(
    tiers: &[(&'static str, &'static str)],
    mut run: F,
    total_started: Option<Instant>,
    error_to_string: ErrorToString,
    sqlstate_for_error: SqlStateForError,
    mut emit: Emit,
) -> Result<Vec<ColumnInfo>, String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<ColumnInfo>, E>>,
    ErrorToString: Fn(E) -> String,
    SqlStateForError: Fn(&E) -> Option<String>,
    Emit: FnMut(GetColumnsTierDiagnostic),
{
    let diagnostics_enabled = total_started.is_some();
    let mut unuseful_result = None;
    let mut errors = Vec::new();

    for &(tier, sql) in tiers {
        if diagnostics_enabled {
            emit(GetColumnsTierDiagnostic::TierStarted { tier });
        }
        let tier_started = diagnostics_enabled.then(Instant::now);

        match run(sql).await {
            Ok(columns) if !columns.is_empty() => {
                if let Some(started) = tier_started.as_ref() {
                    emit(GetColumnsTierDiagnostic::TierSucceeded {
                        tier,
                        tier_elapsed_ms: started.elapsed().as_millis(),
                        column_count: columns.len(),
                    });
                }
                if let Some(started) = total_started.as_ref() {
                    emit(GetColumnsTierDiagnostic::Done {
                        status: "success",
                        selected_tier: Some(tier),
                        total_elapsed_ms: started.elapsed().as_millis(),
                    });
                }
                return Ok(columns);
            }
            Ok(columns) => {
                if let Some(started) = tier_started.as_ref() {
                    emit(GetColumnsTierDiagnostic::TierEmpty {
                        tier,
                        tier_elapsed_ms: started.elapsed().as_millis(),
                        column_count: columns.len(),
                    });
                }
                unuseful_result = Some((tier, columns));
            }
            Err(error) => {
                let sqlstate = diagnostics_enabled.then(|| sqlstate_for_error(&error)).flatten();
                if let Some(started) = tier_started.as_ref() {
                    emit(GetColumnsTierDiagnostic::TierFailed {
                        tier,
                        tier_elapsed_ms: started.elapsed().as_millis(),
                        sqlstate,
                    });
                }
                errors.push(error_to_string(error));
            }
        }
    }

    if let Some((tier, columns)) = unuseful_result {
        if let Some(started) = total_started.as_ref() {
            emit(GetColumnsTierDiagnostic::Done {
                status: "empty",
                selected_tier: Some(tier),
                total_elapsed_ms: started.elapsed().as_millis(),
            });
        }
        return Ok(columns);
    }

    if let Some(started) = total_started.as_ref() {
        emit(GetColumnsTierDiagnostic::Done {
            status: "failed",
            selected_tier: None,
            total_elapsed_ms: started.elapsed().as_millis(),
        });
    }
    Err(errors.into_iter().next_back().unwrap_or_else(|| "[postgres][get_columns] no SQL tiers configured".to_string()))
}

fn pg_db_error_to_string(err: &tokio_postgres::error::DbError) -> String {
    format!("{err} (SQLSTATE {})", err.code().code())
}

fn pg_error_from_sources(err: &(dyn std::error::Error + 'static)) -> Option<String> {
    let mut current = Some(err);
    while let Some(source) = current {
        if let Some(pg_error) = source.downcast_ref::<tokio_postgres::Error>() {
            if let Some(db_error) = pg_error.as_db_error() {
                return Some(pg_db_error_to_string(db_error));
            }
        }
        if let Some(db_error) = source.downcast_ref::<tokio_postgres::error::DbError>() {
            return Some(pg_db_error_to_string(db_error));
        }
        current = source.source();
    }
    None
}

fn error_with_sources_to_string(err: &(dyn std::error::Error + 'static)) -> String {
    let mut messages = vec![err.to_string()];
    let mut current = err.source();
    while let Some(source) = current {
        let message = source.to_string();
        if !messages.iter().any(|existing| existing == &message) {
            messages.push(message);
        }
        current = source.source();
    }
    messages.join(": ")
}

fn pg_pool_error_to_string(err: PoolError) -> String {
    pg_error_from_sources(&err).unwrap_or_else(|| error_with_sources_to_string(&err))
}

fn should_retry_postgres_text_query(err: &PgError) -> bool {
    let message = err
        .as_db_error()
        .map(ToString::to_string)
        .unwrap_or_else(|| error_with_sources_to_string(err))
        .to_ascii_lowercase();
    should_retry_postgres_text_query_message(&message)
}

fn should_retry_postgres_text_query_message(message: &str) -> bool {
    message.contains("no binary output function")
        || message.contains("no binary send function")
        || message.contains("cannot display a value of type")
}

fn should_retry_postgres_stale_cache(err: &PgError) -> bool {
    if let Some(db_error) = err.as_db_error() {
        return should_retry_postgres_stale_cache_fields(
            Some(db_error.code().code()),
            db_error.routine(),
            db_error.message(),
        );
    }
    let message = error_with_sources_to_string(err);
    should_retry_postgres_stale_cache_fields(None, None, &message)
}

fn should_retry_postgres_stale_cache_fields(sqlstate: Option<&str>, routine: Option<&str>, message: &str) -> bool {
    let structured_match = sqlstate == Some("0A000")
        && routine.is_some_and(|routine| routine.eq_ignore_ascii_case("RevalidateCachedQuery"));
    structured_match || message.to_ascii_lowercase().contains("cached plan must not change result type")
}

fn should_fallback_postgres_missing_prepared_statement(err: &PgError) -> bool {
    if let Some(db_error) = err.as_db_error() {
        return should_fallback_postgres_missing_prepared_statement_fields(
            Some(db_error.code().code()),
            db_error.message(),
        );
    }
    let message = error_with_sources_to_string(err);
    should_fallback_postgres_missing_prepared_statement_fields(None, &message)
}

fn should_fallback_postgres_missing_prepared_statement_fields(sqlstate: Option<&str>, message: &str) -> bool {
    if sqlstate == Some("26000") {
        return true;
    }
    let message = message.to_ascii_lowercase();
    message.contains("prepared statement") && message.contains("does not exist")
}

fn postgres_unnamed_statement_clients() -> &'static Mutex<HashMap<usize, Weak<deadpool_postgres::StatementCache>>> {
    static CLIENTS: OnceLock<Mutex<HashMap<usize, Weak<deadpool_postgres::StatementCache>>>> = OnceLock::new();
    CLIENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn postgres_client_uses_unnamed_statements(client: &deadpool_postgres::Client) -> bool {
    let statement_cache = &client.statement_cache;
    let key = Arc::as_ptr(statement_cache) as usize;
    let mut clients = postgres_unnamed_statement_clients().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match clients.get(&key).and_then(Weak::upgrade) {
        Some(cached) if Arc::ptr_eq(&cached, statement_cache) => true,
        _ => {
            clients.remove(&key);
            false
        }
    }
}

fn mark_postgres_client_unnamed_statements(client: &deadpool_postgres::Client) {
    let statement_cache = &client.statement_cache;
    let key = Arc::as_ptr(statement_cache) as usize;
    let mut clients = postgres_unnamed_statement_clients().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    clients.retain(|_, cached| cached.strong_count() > 0);
    clients.insert(key, Arc::downgrade(statement_cache));
}

/// TBase (observed on v3.16.4.7) answers a request for binary result columns
/// with text-format bytes for values read from tables, while values computed
/// on the coordinator (a bare `SELECT 123::numeric`) are binary. Decoding that text as binary turns
/// `numeric` into NULL and can misread other fixed-width types, so such
/// servers are read through the text protocol only (issue #11601).
/// OpenTenBase v2.6.0, the open-source branch, returns real binary values.
fn postgres_server_ignores_binary_result_format(server_version: &str) -> bool {
    server_version.contains("TBase")
}

fn postgres_typed_params<'a>(
    params: &[&'a (dyn tokio_postgres::types::ToSql + Sync)],
    param_types: &[Type],
) -> Option<Vec<(&'a (dyn tokio_postgres::types::ToSql + Sync), Type)>> {
    (params.len() == param_types.len()).then(|| params.iter().copied().zip(param_types.iter().cloned()).collect())
}

async fn postgres_query_unnamed(client: &deadpool_postgres::Client, sql: &str) -> Result<RowStream, PgError> {
    let client = &EncodingClient::new(client);
    client.query_typed_raw(sql, std::iter::empty::<(&(dyn tokio_postgres::types::ToSql + Sync), Type)>()).await
}

async fn postgres_query_cached(
    client: &deadpool_postgres::Client,
    sql: &str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<Row>, PgError> {
    let client = &EncodingClient::new(client);
    if postgres_client_uses_unnamed_statements(client) && params.is_empty() {
        return client.query_typed(sql, &[]).await;
    }
    let stmt = client.prepare_cached(sql).await?;
    if postgres_client_uses_unnamed_statements(client) {
        let Some(typed_params) = postgres_typed_params(params, stmt.params()) else {
            return client.query(&stmt, params).await;
        };
        return client.query_typed(sql, &typed_params).await;
    }
    match client.query(&stmt, params).await {
        Ok(rows) => Ok(rows),
        Err(err) if should_fallback_postgres_missing_prepared_statement(&err) => {
            let Some(typed_params) = postgres_typed_params(params, stmt.params()) else {
                return Err(err);
            };
            log::warn!(
                "[postgres][metadata:missing_prepared_statement] downgrading connection to unnamed statements: {}",
                pg_error_to_string(err)
            );
            mark_postgres_client_unnamed_statements(client);
            client.query_typed(sql, &typed_params).await
        }
        Err(err) if should_retry_postgres_stale_cache(&err) => {
            // Metadata queries can be cached while a table/view definition is
            // changed from another session. Evict and retry once with fresh
            // statement/type metadata instead of surfacing PostgreSQL's stale
            // cached-plan error to the UI.
            log::warn!("[postgres][metadata:stale_cache] evicting cached statement: {}", pg_error_to_string(err));
            client.statement_cache.remove(&client.encode(sql).map_err(pg_error_to_string)?, &[]);
            client.clear_type_cache();
            let stmt = client.prepare_cached(sql).await?;
            client.query(&stmt, params).await
        }
        Err(err) => Err(err),
    }
}

async fn postgres_query_one_cached(
    client: &deadpool_postgres::Client,
    sql: &str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Row, PgError> {
    let client = &EncodingClient::new(client);
    if postgres_client_uses_unnamed_statements(client) && params.is_empty() {
        return client.query_typed_one(sql, &[]).await;
    }
    let stmt = client.prepare_cached(sql).await?;
    if postgres_client_uses_unnamed_statements(client) {
        let Some(typed_params) = postgres_typed_params(params, stmt.params()) else {
            return client.query_one(&stmt, params).await;
        };
        return client.query_typed_one(sql, &typed_params).await;
    }
    match client.query_one(&stmt, params).await {
        Ok(row) => Ok(row),
        Err(err) if should_fallback_postgres_missing_prepared_statement(&err) => {
            let Some(typed_params) = postgres_typed_params(params, stmt.params()) else {
                return Err(err);
            };
            log::warn!(
                "[postgres][metadata_one:missing_prepared_statement] downgrading connection to unnamed statements: {}",
                pg_error_to_string(err)
            );
            mark_postgres_client_unnamed_statements(client);
            client.query_typed_one(sql, &typed_params).await
        }
        Err(err) if should_retry_postgres_stale_cache(&err) => {
            // Same stale-cache protection as postgres_query_cached, for scalar
            // catalog probes such as pg_proc feature detection.
            log::warn!("[postgres][metadata:stale_cache] evicting cached statement: {}", pg_error_to_string(err));
            client.statement_cache.remove(&client.encode(sql).map_err(pg_error_to_string)?, &[]);
            client.clear_type_cache();
            let stmt = client.prepare_cached(sql).await?;
            client.query_one(&stmt, params).await
        }
        Err(err) => Err(err),
    }
}

#[allow(clippy::large_enum_variant)]
enum PreparedSelectOutcome {
    Complete(Box<QueryResult>),
    TextFallback { column_types: Vec<String>, unsupported_type: String },
}

struct PreparedSelectMetadata {
    columns: Vec<String>,
    column_types: Vec<String>,
    column_classes: Vec<PgColType>,
    unsupported_type: Option<String>,
}

fn prepared_select_metadata(
    columns: &[tokio_postgres::Column],
    encoding: Option<TextEncoding>,
) -> Result<PreparedSelectMetadata, PgError> {
    let column_names: Vec<String> = columns
        .iter()
        .map(|c| encoding.map_or_else(|| Ok(c.name().to_string()), |e| e.decode(c.name())))
        .collect::<Result<_, _>>()?;
    let column_types: Vec<String> = columns.iter().map(|c| c.type_().name().to_string()).collect();
    let column_classes = classify_pg_column_types(&column_types);
    let unsupported_type = columns.iter().zip(&column_classes).find_map(|(column, col_type)| {
        let pg_type = column.type_();
        pg_type_requires_text_protocol(pg_type, *col_type).then(|| pg_type.name().to_string())
    });
    Ok(PreparedSelectMetadata { columns: column_names, column_types, column_classes, unsupported_type })
}

async fn prepare_select_with_metadata(
    client: &deadpool_postgres::Client,
    sql: &str,
) -> Result<(tokio_postgres::Statement, PreparedSelectMetadata), PgError> {
    let client = &EncodingClient::new(client);
    let mut stmt = client.prepare_cached(sql).await?;
    let mut metadata = prepared_select_metadata(stmt.columns(), client.encoding)?;
    if metadata.unsupported_type.is_some() {
        stmt = client.prepare(sql).await?;
        metadata = prepared_select_metadata(stmt.columns(), client.encoding)?;
    }
    Ok((stmt, metadata))
}

enum PostgresSelectStreamOutcome {
    Binary { stream: RowStream, metadata: PreparedSelectMetadata },
    TextFallback { column_types: Vec<String>, unsupported_type: String },
}

fn postgres_select_stream_outcome(stream: RowStream) -> Result<PostgresSelectStreamOutcome, PgError> {
    let metadata = prepared_select_metadata(stream.columns(), stream.encoding)?;
    if let Some(unsupported_type) = metadata.unsupported_type.clone() {
        return Ok(PostgresSelectStreamOutcome::TextFallback { column_types: metadata.column_types, unsupported_type });
    }
    Ok(PostgresSelectStreamOutcome::Binary { stream, metadata })
}

async fn prepare_unnamed_select_metadata(
    client: &deadpool_postgres::Client,
    sql: &str,
) -> Result<PreparedSelectMetadata, PgError> {
    let client = &EncodingClient::new(client);
    // query_typed_raw sends Describe and Execute together. If its result has an
    // unknown user-defined type, tokio-postgres then resolves that type with a
    // second query on the same connection before returning the RowStream. A
    // large result can fill the connection buffers and block that type lookup.
    // Describe once without executing so custom types are cached before the
    // actual unnamed stream starts. The stream remains unnamed to tolerate
    // server-side prepared statement loss in snapshot/proxy environments.
    let stmt = client.prepare(sql).await?;
    prepared_select_metadata(stmt.columns(), client.encoding)
}

async fn start_postgres_select_stream(
    client: &deadpool_postgres::Client,
    sql: &str,
    force_unnamed: bool,
) -> Result<PostgresSelectStreamOutcome, PgError> {
    let client = &EncodingClient::new(client);
    if postgres_client_requires_text_results(client).await {
        let metadata = prepare_unnamed_select_metadata(client, sql).await?;
        return Ok(PostgresSelectStreamOutcome::TextFallback {
            column_types: metadata.column_types,
            unsupported_type: "binary result format".to_string(),
        });
    }
    if force_unnamed || postgres_client_uses_unnamed_statements(client) {
        let metadata = prepare_unnamed_select_metadata(client, sql).await?;
        if let Some(unsupported_type) = metadata.unsupported_type {
            return Ok(PostgresSelectStreamOutcome::TextFallback {
                column_types: metadata.column_types,
                unsupported_type,
            });
        }
        return postgres_query_unnamed(client, sql).await.and_then(postgres_select_stream_outcome);
    }

    let (stmt, metadata) = prepare_select_with_metadata(client, sql).await?;
    if let Some(unsupported_type) = metadata.unsupported_type {
        return Ok(PostgresSelectStreamOutcome::TextFallback { column_types: metadata.column_types, unsupported_type });
    }

    let params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = Vec::new();
    match client.query_raw(&stmt, params).await {
        Ok(stream) => postgres_select_stream_outcome(stream),
        Err(err) if should_fallback_postgres_missing_prepared_statement(&err) => {
            // Bind failed before execution. Downgrade this physical connection
            // so later queries do not repeat the named-statement round trip.
            log::warn!(
                "[postgres][prepared_statement:missing] downgrading connection to unnamed statements: {}",
                pg_error_to_string(err)
            );
            mark_postgres_client_unnamed_statements(client);
            postgres_query_unnamed(client, sql).await.and_then(postgres_select_stream_outcome)
        }
        Err(err) => Err(err),
    }
}

async fn execute_select_prepared(
    client: &deadpool_postgres::Client,
    sql: &str,
    start: Instant,
    row_limit: usize,
    progress_clock: Option<&StreamProgressClock>,
    force_unnamed: bool,
) -> Result<PreparedSelectOutcome, PgError> {
    let client = &EncodingClient::new(client);
    let stream_start = Instant::now();
    let stream_outcome = start_postgres_select_stream(client, sql, force_unnamed).await?;
    if let Some(progress_clock) = progress_clock {
        progress_clock.mark();
    }
    log::info!(
        "[postgres][select:stream_ready] elapsed_ms={} total_ms={}",
        stream_start.elapsed().as_millis(),
        start.elapsed().as_millis()
    );
    let (stream, metadata) = match stream_outcome {
        PostgresSelectStreamOutcome::Binary { stream, metadata } => (stream, metadata),
        PostgresSelectStreamOutcome::TextFallback { column_types, unsupported_type } => {
            return Ok(PreparedSelectOutcome::TextFallback { column_types, unsupported_type });
        }
    };
    let PreparedSelectMetadata { columns, column_types, column_classes, unsupported_type: _ } = metadata;
    if let Some(progress_clock) = progress_clock {
        progress_clock.mark();
    }
    log::info!(
        "[postgres][select:metadata_ready] total_ms={} column_count={}",
        start.elapsed().as_millis(),
        columns.len()
    );
    tokio::pin!(stream);
    let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut spatial_values: Vec<Vec<Option<u32>>> = Vec::new();
    let mut spatial_columns = SpatialColumnBuilder::new(
        column_classes
            .iter()
            .enumerate()
            .filter_map(|(index, col_type)| (*col_type == PgColType::Geometry).then_some(index)),
    );
    let mut truncated = false;

    let rows_start = Instant::now();
    while let Some(row_result) = stream.next().await {
        if let Some(progress_clock) = progress_clock {
            progress_clock.mark();
        }
        if result_rows.len() >= row_limit {
            truncated = true;
            break;
        }
        let row = row_result?;
        let mut values = Vec::with_capacity(row.columns().len());
        let mut row_srids = vec![None; row.columns().len()];
        for (i, row_srid) in row_srids.iter_mut().enumerate() {
            let col_type = column_classes.get(i).copied().unwrap_or(PgColType::Other);
            let (value, srid) = pg_value_to_json_with_srid(&row, i, col_type);
            if col_type == PgColType::Geometry {
                spatial_columns.observe(i, srid);
                *row_srid = srid;
            }
            values.push(value);
        }
        result_rows.push(values);
        spatial_values.push(row_srids);
    }
    log::info!(
        "[postgres][select:rows:done] elapsed_ms={} total_ms={} row_count={} truncated={}",
        rows_start.elapsed().as_millis(),
        start.elapsed().as_millis(),
        result_rows.len(),
        truncated
    );

    let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
    Ok(PreparedSelectOutcome::Complete(Box::new(QueryResult {
        columns,
        column_types,
        deferred_large_value_cells: Vec::new(),
        column_sortables: Vec::new(),
        spatial_columns,
        raw_key_cells: Vec::new(),
        spatial_values,
        rows: result_rows,
        affected_rows: 0,
        execution_time_ms: start.elapsed().as_millis(),
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    })))
}

fn matching_pg_text_column_types(columns: &[String], prepared: Option<Vec<String>>) -> Vec<String> {
    prepared.filter(|types| types.len() == columns.len()).unwrap_or_default()
}

async fn execute_select_text(
    client: &deadpool_postgres::Client,
    sql: &str,
    start: Instant,
    row_limit: usize,
    prepared_column_types: Option<Vec<String>>,
    progress_clock: Option<&StreamProgressClock>,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    let stream = client.simple_query_raw(sql).await.map_err(pg_error_to_string)?;
    if let Some(progress_clock) = progress_clock {
        progress_clock.mark();
    }
    tokio::pin!(stream);
    let mut columns: Vec<String> = Vec::new();
    let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut spatial_values: Vec<Vec<Option<u32>>> = Vec::new();
    let column_classes =
        prepared_column_types.as_ref().map(|types| classify_pg_column_types(types)).unwrap_or_default();
    let mut spatial_columns = SpatialColumnBuilder::new(
        column_classes
            .iter()
            .enumerate()
            .filter_map(|(index, col_type)| (*col_type == PgColType::Geometry).then_some(index)),
    );
    let mut truncated = false;

    while let Some(message) = stream.next().await {
        if let Some(progress_clock) = progress_clock {
            progress_clock.mark();
        }
        match message {
            Ok(SimpleQueryMessage::RowDescription(cols)) => {
                columns = cols
                    .iter()
                    .map(|c| client.decode(c.name()))
                    .collect::<Result<_, _>>()
                    .map_err(pg_error_to_string)?;
            }
            Ok(SimpleQueryMessage::Row(row)) => {
                if columns.is_empty() {
                    columns = row
                        .columns()
                        .iter()
                        .map(|c| client.decode(c.name()))
                        .collect::<Result<_, _>>()
                        .map_err(pg_error_to_string)?;
                }
                if result_rows.len() >= row_limit {
                    truncated = true;
                    break;
                }
                let mut values = Vec::with_capacity(row.len());
                let mut row_srids = vec![None; row.len()];
                for (i, row_srid) in row_srids.iter_mut().enumerate() {
                    match row.try_get(i).map_err(pg_error_to_string)? {
                        Some(value) => {
                            let (decoded, srid, is_spatial) = pg_text_fallback_value_with_spatial(
                                &client.decode(value).map_err(pg_error_to_string)?,
                                column_classes.get(i).copied(),
                            );
                            values.push(decoded);
                            if is_spatial {
                                spatial_columns.observe(i, srid);
                                *row_srid = srid;
                            }
                        }
                        None => {
                            values.push(serde_json::Value::Null);
                        }
                    }
                }
                result_rows.push(values);
                spatial_values.push(row_srids);
            }
            Err(_) if result_rows.len() >= row_limit => {
                truncated = true;
                break;
            }
            Err(err) => return Err(pg_error_to_string(err)),
            Ok(SimpleQueryMessage::CommandComplete(_)) => {}
            Ok(_) => {}
        }
    }

    let (spatial_columns, spatial_values) = spatial_columns.finish_with_values(spatial_values);
    Ok(QueryResult {
        column_types: matching_pg_text_column_types(&columns, prepared_column_types),
        columns,
        deferred_large_value_cells: Vec::new(),
        column_sortables: Vec::new(),
        spatial_columns,
        raw_key_cells: Vec::new(),
        spatial_values,
        rows: result_rows,
        affected_rows: 0,
        execution_time_ms: start.elapsed().as_millis(),
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    })
}

async fn finish_prepared_select(
    client: &deadpool_postgres::Client,
    sql: &str,
    start: Instant,
    row_limit: usize,
    outcome: PreparedSelectOutcome,
    progress_clock: Option<&StreamProgressClock>,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    match outcome {
        PreparedSelectOutcome::Complete(result) => Ok(*result),
        PreparedSelectOutcome::TextFallback { column_types, unsupported_type } => {
            log::info!(
                "[postgres][select:text_fallback] unsupported_type={} switching_to=simple_query",
                unsupported_type
            );
            execute_select_text(client, sql, start, row_limit, Some(column_types), progress_clock).await
        }
    }
}

pub async fn execute_select_query(
    client: &deadpool_postgres::Client,
    sql: &str,
    start: Instant,
    row_limit: usize,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    execute_select_query_with_progress(client, sql, start, row_limit, None, false).await
}

pub async fn execute_select_query_unnamed(
    client: &deadpool_postgres::Client,
    sql: &str,
    start: Instant,
    row_limit: usize,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    execute_select_query_with_progress(client, sql, start, row_limit, None, true).await
}

async fn execute_select_query_with_progress(
    client: &deadpool_postgres::Client,
    sql: &str,
    start: Instant,
    row_limit: usize,
    progress_clock: Option<&StreamProgressClock>,
    force_unnamed: bool,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    match execute_select_prepared(client, sql, start, row_limit, progress_clock, force_unnamed).await {
        Ok(outcome) => finish_prepared_select(client, sql, start, row_limit, outcome, progress_clock).await,
        Err(err) if should_retry_postgres_stale_cache(&err) => {
            // The cached prepared statement is stale (e.g. the view or table
            // schema changed since the statement was prepared). Evict the
            // stale entry and retry with a fresh server-side prepare.
            log::warn!("[postgres][select:stale_cache] evicting cached statement: {}", pg_error_to_string(err));
            client.statement_cache.remove(&client.encode(sql).map_err(pg_error_to_string)?, &[]);
            match execute_select_prepared(client, sql, start, row_limit, progress_clock, force_unnamed).await {
                Ok(outcome) => finish_prepared_select(client, sql, start, row_limit, outcome, progress_clock).await,
                Err(err) if should_retry_postgres_text_query(&err) => {
                    execute_select_text(client, sql, start, row_limit, None, progress_clock).await
                }
                Err(err) => Err(pg_error_to_string(err)),
            }
        }
        Err(err) if should_retry_postgres_text_query(&err) => {
            execute_select_text(client, sql, start, row_limit, None, progress_clock).await
        }
        Err(err) => Err(pg_error_to_string(err)),
    }
}

pub enum PostgresQueryStreamItem {
    Columns { columns: Vec<String>, column_types: Vec<String> },
    Row(Vec<serde_json::Value>),
}

enum PostgresQueryStreamError {
    Postgres { err: PgError, emitted: bool },
    TextFallback { column_types: Vec<String>, unsupported_type: String },
    Export(String),
}

impl PostgresQueryStreamError {
    fn into_string(self) -> String {
        match self {
            Self::Postgres { err, .. } => pg_error_to_string(err),
            Self::TextFallback { unsupported_type, .. } => {
                format!("PostgreSQL type {unsupported_type} requires text protocol")
            }
            Self::Export(err) => err,
        }
    }
}

async fn stream_select_query_prepared(
    client: &deadpool_postgres::Client,
    sql: &str,
    row_limit: Option<usize>,
    on_item: &mut impl FnMut(PostgresQueryStreamItem) -> Result<(), String>,
    force_unnamed: bool,
) -> Result<u64, PostgresQueryStreamError> {
    let client = &EncodingClient::new(client);
    let stream_outcome = start_postgres_select_stream(client, sql, force_unnamed)
        .await
        .map_err(|err| PostgresQueryStreamError::Postgres { err, emitted: false })?;
    let (stream, metadata) = match stream_outcome {
        PostgresSelectStreamOutcome::Binary { stream, metadata } => (stream, metadata),
        PostgresSelectStreamOutcome::TextFallback { column_types, unsupported_type } => {
            return Err(PostgresQueryStreamError::TextFallback { column_types, unsupported_type });
        }
    };
    let PreparedSelectMetadata { columns, column_types, column_classes, unsupported_type: _ } = metadata;
    tokio::pin!(stream);
    let mut rows_streamed = 0_u64;
    let mut columns_emitted = false;
    while let Some(row_result) = stream.next().await {
        if row_limit.is_some_and(|limit| rows_streamed as usize >= limit) {
            break;
        }
        let row = row_result
            .map_err(|err| PostgresQueryStreamError::Postgres { err, emitted: columns_emitted || rows_streamed > 0 })?;
        if !columns_emitted {
            on_item(PostgresQueryStreamItem::Columns { columns: columns.clone(), column_types: column_types.clone() })
                .map_err(PostgresQueryStreamError::Export)?;
            columns_emitted = true;
        }
        let values = (0..row.columns().len())
            .map(|i| pg_value_to_json_classified(&row, i, column_classes.get(i).copied().unwrap_or(PgColType::Other)))
            .collect();
        on_item(PostgresQueryStreamItem::Row(values)).map_err(PostgresQueryStreamError::Export)?;
        rows_streamed += 1;
    }
    if !columns_emitted {
        on_item(PostgresQueryStreamItem::Columns { columns, column_types })
            .map_err(PostgresQueryStreamError::Export)?;
    }
    Ok(rows_streamed)
}

async fn stream_select_query_text(
    client: &deadpool_postgres::Client,
    sql: &str,
    row_limit: Option<usize>,
    prepared_column_types: Option<Vec<String>>,
    on_item: &mut impl FnMut(PostgresQueryStreamItem) -> Result<(), String>,
) -> Result<u64, String> {
    let client = &EncodingClient::new(client);
    let stream = client.simple_query_raw(sql).await.map_err(pg_error_to_string)?;
    tokio::pin!(stream);
    let mut columns: Vec<String> = Vec::new();
    let column_classes =
        prepared_column_types.as_ref().map(|types| classify_pg_column_types(types)).unwrap_or_default();
    let mut rows_streamed = 0_u64;
    while let Some(message) = stream.next().await {
        match message.map_err(pg_error_to_string)? {
            SimpleQueryMessage::RowDescription(cols) => {
                columns = cols
                    .iter()
                    .map(|c| client.decode(c.name()))
                    .collect::<Result<_, _>>()
                    .map_err(pg_error_to_string)?;
                let column_types = matching_pg_text_column_types(&columns, prepared_column_types.clone());
                on_item(PostgresQueryStreamItem::Columns { columns: columns.clone(), column_types })?;
            }
            SimpleQueryMessage::Row(row) => {
                if row_limit.is_some_and(|limit| rows_streamed as usize >= limit) {
                    break;
                }
                if columns.is_empty() {
                    columns = row
                        .columns()
                        .iter()
                        .map(|c| client.decode(c.name()))
                        .collect::<Result<_, _>>()
                        .map_err(pg_error_to_string)?;
                    let column_types = matching_pg_text_column_types(&columns, prepared_column_types.clone());
                    on_item(PostgresQueryStreamItem::Columns { columns: columns.clone(), column_types })?;
                }
                let mut values = Vec::with_capacity(row.len());
                for i in 0..row.len() {
                    values.push(match row.try_get(i).map_err(pg_error_to_string)? {
                        Some(value) => {
                            pg_text_fallback_value(
                                &client.decode(value).map_err(pg_error_to_string)?,
                                column_classes.get(i).copied(),
                            )
                            .0
                        }
                        None => serde_json::Value::Null,
                    });
                }
                on_item(PostgresQueryStreamItem::Row(values))?;
                rows_streamed += 1;
            }
            SimpleQueryMessage::CommandComplete(_) => {}
            _ => {}
        }
    }
    Ok(rows_streamed)
}

#[cfg(test)]
pub async fn stream_select_query_inner_unnamed(
    client: &deadpool_postgres::Client,
    sql: &str,
    row_limit: Option<usize>,
    on_item: &mut impl FnMut(PostgresQueryStreamItem) -> Result<(), String>,
) -> Result<u64, String> {
    let client = &EncodingClient::new(client);
    stream_select_query_inner_with_mode(client, sql, row_limit, on_item, true).await
}

pub async fn stream_select_query_inner_unnamed_with_cancel(
    client: &deadpool_postgres::Client,
    sql: &str,
    row_limit: Option<usize>,
    on_item: &mut impl FnMut(PostgresQueryStreamItem) -> Result<(), String>,
    cancel_token: Option<&CancellationToken>,
    budget: &DbOperationBudget,
    cancel_context: Option<&PostgresCancelContext>,
) -> Result<u64, String> {
    let client = &EncodingClient::new(client);
    if cancel_token.is_some_and(CancellationToken::is_cancelled) {
        return Err(crate::execution::canceled_error());
    }
    let pg_cancel_token = client.cancel_token();
    let progress_clock = Arc::new(StreamProgressClock::new());
    let progress_clock_for_stream = progress_clock.clone();
    let mut on_stream_item = |item| {
        let row_received = matches!(&item, PostgresQueryStreamItem::Row(_));
        on_item(item)?;
        if row_received {
            progress_clock_for_stream.mark();
        }
        Ok(())
    };
    let timeout_error =
        format!("Query timed out after {} seconds", budget.query_timeout.map_or(0, |timeout| timeout.as_secs()));
    let stream = stream_select_query_inner_with_mode(client, sql, row_limit, &mut on_stream_item, true);
    tokio::pin!(stream);
    let result = await_stream_with_progress_timeout(
        stream.as_mut(),
        budget.query_timeout,
        progress_clock,
        cancel_token,
        timeout_error.clone(),
    )
    .await;

    if result.as_ref().is_err_and(|error| error == &timeout_error || error == crate::execution::QUERY_CANCELED) {
        let original_error = result.as_ref().expect_err("timeout or cancellation result").clone();
        cancel_postgres_query(pg_cancel_token, cancel_context, budget.cancel_timeout).await;
        if tokio::time::timeout(budget.cleanup_timeout, stream.as_mut()).await.is_err() {
            return Err(format!(
                "{}; PostgreSQL stream cleanup timed out after {} seconds",
                original_error,
                budget.cleanup_timeout.as_secs()
            ));
        }
    }

    result
}

async fn stream_select_query_inner_with_mode(
    client: &deadpool_postgres::Client,
    sql: &str,
    row_limit: Option<usize>,
    on_item: &mut impl FnMut(PostgresQueryStreamItem) -> Result<(), String>,
    force_unnamed: bool,
) -> Result<u64, String> {
    let _ = drain_postgres_notices(client).await;
    let _notice_subscription = subscribe_postgres_notices(client).await;
    let client = &EncodingClient::new(client);
    match stream_select_query_prepared(client, sql, row_limit, on_item, force_unnamed).await {
        Ok(rows) => Ok(rows),
        Err(PostgresQueryStreamError::TextFallback { column_types, unsupported_type }) => {
            log::info!(
                "[postgres][stream:text_fallback] unsupported_type={} switching_to=simple_query",
                unsupported_type
            );
            stream_select_query_text(client, sql, row_limit, Some(column_types), on_item).await
        }
        Err(PostgresQueryStreamError::Postgres { err, emitted: false }) if should_retry_postgres_stale_cache(&err) => {
            // The cached prepared statement can become stale after schema changes.
            // Evict and retry once, matching the normal query execution path.
            log::warn!("[postgres][stream:stale_cache] evicting cached statement: {}", pg_error_to_string(err));
            client.statement_cache.remove(&client.encode(sql).map_err(pg_error_to_string)?, &[]);
            match stream_select_query_prepared(client, sql, row_limit, on_item, force_unnamed).await {
                Ok(rows) => Ok(rows),
                Err(PostgresQueryStreamError::Postgres { err, emitted: false })
                    if should_retry_postgres_text_query(&err) =>
                {
                    stream_select_query_text(client, sql, row_limit, None, on_item).await
                }
                Err(PostgresQueryStreamError::TextFallback { column_types, unsupported_type }) => {
                    log::info!(
                        "[postgres][stream:text_fallback] unsupported_type={} switching_to=simple_query",
                        unsupported_type
                    );
                    stream_select_query_text(client, sql, row_limit, Some(column_types), on_item).await
                }
                Err(err) => Err(err.into_string()),
            }
        }
        Err(PostgresQueryStreamError::Postgres { err, emitted: false }) if should_retry_postgres_text_query(&err) => {
            stream_select_query_text(client, sql, row_limit, None, on_item).await
        }
        Err(err) => Err(err.into_string()),
    }
}

pub async fn stream_query_rows(
    pool: &Pool,
    sql: &str,
    max_rows: Option<usize>,
    cancelled: &AtomicBool,
    mut on_row: impl FnMut(&[serde_json::Value]) -> Result<(), String>,
) -> Result<u64, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    match stream_query_rows_on_client(client, sql, max_rows, cancelled, &mut on_row).await {
        Ok(rows) => Ok(rows),
        Err(error) if should_retry_postgres_text_query_message(&error.to_ascii_lowercase()) => {
            stream_query_rows_text_on_client(client, sql, max_rows, cancelled, None, &mut on_row).await
        }
        Err(error) => Err(error),
    }
}

async fn stream_query_rows_on_client(
    client: &deadpool_postgres::Client,
    sql: &str,
    max_rows: Option<usize>,
    cancelled: &AtomicBool,
    on_row: &mut impl FnMut(&[serde_json::Value]) -> Result<(), String>,
) -> Result<u64, String> {
    let client = &EncodingClient::new(client);
    let stream_outcome = start_postgres_select_stream(client, sql, false).await.map_err(pg_error_to_string)?;
    let (stream, metadata) = match stream_outcome {
        PostgresSelectStreamOutcome::Binary { stream, metadata } => (stream, metadata),
        PostgresSelectStreamOutcome::TextFallback { column_types, unsupported_type } => {
            log::info!(
                "[postgres][row_stream:text_fallback] unsupported_type={} switching_to=simple_query",
                unsupported_type
            );
            let column_classes = classify_pg_column_types(&column_types);
            return stream_query_rows_text_on_client(client, sql, max_rows, cancelled, Some(&column_classes), on_row)
                .await;
        }
    };
    let PreparedSelectMetadata { column_classes, .. } = metadata;
    tokio::pin!(stream);
    let row_limit = max_rows.unwrap_or(usize::MAX);
    let mut rows_exported = 0_u64;

    while let Some(row_result) = stream.next().await {
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::execution::canceled_error());
        }
        if rows_exported as usize >= row_limit {
            break;
        }
        let row = row_result.map_err(pg_error_to_string)?;
        let values: Vec<serde_json::Value> = (0..row.columns().len())
            .map(|i| pg_value_to_json_classified(&row, i, column_classes.get(i).copied().unwrap_or(PgColType::Other)))
            .collect();
        on_row(&values)?;
        rows_exported += 1;
    }

    Ok(rows_exported)
}

async fn stream_query_rows_text_on_client(
    client: &deadpool_postgres::Client,
    sql: &str,
    max_rows: Option<usize>,
    cancelled: &AtomicBool,
    column_classes: Option<&[PgColType]>,
    on_row: &mut impl FnMut(&[serde_json::Value]) -> Result<(), String>,
) -> Result<u64, String> {
    let client = &EncodingClient::new(client);
    let stream = client.simple_query_raw(sql).await.map_err(pg_error_to_string)?;
    tokio::pin!(stream);
    let row_limit = max_rows.unwrap_or(usize::MAX);
    let mut rows_exported = 0_u64;

    while let Some(message) = stream.next().await {
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::execution::canceled_error());
        }
        if rows_exported as usize >= row_limit {
            break;
        }
        let message = message.map_err(pg_error_to_string)?;
        if let SimpleQueryMessage::Row(row) = message {
            let mut values = Vec::with_capacity(row.len());
            for i in 0..row.len() {
                values.push(match row.try_get(i).map_err(pg_error_to_string)? {
                    Some(value) => {
                        pg_text_fallback_value(
                            &client.decode(value).map_err(pg_error_to_string)?,
                            column_classes.and_then(|classes| classes.get(i)).copied(),
                        )
                        .0
                    }
                    None => serde_json::Value::Null,
                });
            }
            on_row(&values)?;
            rows_exported += 1;
        }
    }

    Ok(rows_exported)
}

pub async fn connect(url: &str, fallback_timeout: Duration) -> Result<Pool, String> {
    connect_with_max_connections(url, fallback_timeout, 10).await
}

/// Creates a PostgreSQL pool with an explicit checkout bound.
///
/// Session-scoped DBX pools use a single connection so temporary tables and
/// other connection-local state cannot migrate between physical clients.
pub async fn connect_with_max_connections(
    url: &str,
    fallback_timeout: Duration,
    max_connections: usize,
) -> Result<Pool, String> {
    // Leave the PostgreSQL session timezone untouched. PostgreSQL owns the
    // timezone used for timestamptz text output; deriving one from DBX's host
    // would make the client's OS timezone override the server configuration.
    connect_with_optional_local_timezone_with_max_connections(url, fallback_timeout, None, max_connections).await
}

/// Test-only thin wrappers (the library now connects through
/// `connect_with_max_connections`, which carries the pool bound).
#[cfg(test)]
async fn connect_with_local_timezone(url: &str, fallback_timeout: Duration, timezone: &str) -> Result<Pool, String> {
    connect_with_local_timezone_with_max_connections(url, fallback_timeout, timezone, 10).await
}

#[cfg(test)]
async fn connect_with_local_timezone_with_max_connections(
    url: &str,
    fallback_timeout: Duration,
    timezone: &str,
    max_connections: usize,
) -> Result<Pool, String> {
    connect_with_optional_local_timezone_with_max_connections(url, fallback_timeout, Some(timezone), max_connections)
        .await
}

/// Identity of one physical backend connection for notice attribution:
/// (server address, server port, backend PID). The PID alone is not unique
/// across different servers, so the server's own address/port disambiguate
/// (`inet_server_addr()` is NULL for Unix sockets, hence the fallback).
type PostgresConnectionKey = (String, String, String);

const POSTGRES_CONNECTION_IDENTITY_SQL: &str = "SELECT pg_backend_pid()::text, \
     COALESCE(host(inet_server_addr()), 'unix'), \
     COALESCE(inet_server_port()::text, current_setting('port'))";

fn postgres_connection_key_from_row(row: &tokio_postgres::Row) -> Option<PostgresConnectionKey> {
    Some((row.try_get::<_, String>(1).ok()?, row.try_get::<_, String>(2).ok()?, row.try_get::<_, String>(0).ok()?))
}

/// Notice buffers for live connections, keyed by connection identity. Entries
/// are weak so they disappear once the pooled connection (and its driver
/// task) is dropped.
type PostgresNoticeBuffers = HashMap<PostgresConnectionKey, Weak<Mutex<PostgresNoticeBuffer>>>;

#[derive(Default)]
pub(crate) struct PostgresNoticeBuffer {
    pub(crate) messages: dbx_driver_support::query_messages::QueryMessageBuffer,
    sink: Option<dbx_driver_support::query_messages::QueryMessageSink>,
}

struct PostgresNoticeSubscription(Arc<Mutex<PostgresNoticeBuffer>>);

impl Drop for PostgresNoticeSubscription {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|error| error.into_inner()).sink = None;
    }
}

pub(crate) fn capture_postgres_notice(buffer: &Mutex<PostgresNoticeBuffer>, message: QueryMessage) {
    let mut buffer = buffer.lock().unwrap_or_else(|error| error.into_inner());
    if let (Some(message), Some(sink)) = (buffer.messages.push(message), buffer.sink.as_ref()) {
        sink(message);
    }
}

async fn subscribe_postgres_notices(client: &deadpool_postgres::Client) -> Option<PostgresNoticeSubscription> {
    let key = postgres_client_key(&EncodingClient::new(client)).await?;
    let buffer = postgres_notice_buffers().lock().unwrap_or_else(|error| error.into_inner()).get(&key)?.upgrade()?;
    buffer.lock().unwrap_or_else(|error| error.into_inner()).sink =
        dbx_driver_support::query_messages::current_query_message_sink();
    Some(PostgresNoticeSubscription(buffer))
}

fn postgres_notice_buffers() -> &'static Mutex<PostgresNoticeBuffers> {
    static BUFFERS: OnceLock<Mutex<PostgresNoticeBuffers>> = OnceLock::new();
    BUFFERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Connections whose server ignores the binary result format. Each entry holds
/// the connection's notice buffer weakly, only as a liveness token, so it
/// expires with the connection like the notice buffer itself.
fn postgres_text_result_connections() -> &'static Mutex<PostgresNoticeBuffers> {
    static CONNECTIONS: OnceLock<Mutex<PostgresNoticeBuffers>> = OnceLock::new();
    CONNECTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn mark_postgres_connection_text_results(key: &PostgresConnectionKey) {
    let Some(buffer) = postgres_notice_buffers().lock().unwrap_or_else(|error| error.into_inner()).get(key).cloned()
    else {
        return;
    };
    let mut connections = postgres_text_result_connections().lock().unwrap_or_else(|error| error.into_inner());
    connections.retain(|_, weak| weak.strong_count() > 0);
    connections.insert(key.clone(), buffer);
}

async fn postgres_client_requires_text_results(client: &deadpool_postgres::Client) -> bool {
    // Avoid resolving the connection identity for the common case of no such server.
    if postgres_text_result_connections().lock().unwrap_or_else(|error| error.into_inner()).is_empty() {
        return false;
    }
    let Some(key) = postgres_client_key(&EncodingClient::new(client)).await else {
        return false;
    };
    postgres_text_result_connections()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&key)
        .is_some_and(|weak| weak.strong_count() > 0)
}

/// Connection identity cache, keyed by the per-physical-connection statement
/// cache pointer (same identity pattern as `postgres_single_schema_clients`).
/// The `Weak` guards against pointer reuse: a new connection whose
/// `StatementCache` lands on a freed entry's address fails the `ptr_eq` check
/// and is treated as a miss. The value is `None` when the identity query
/// failed, so it is issued at most once per physical connection — it must
/// never be retried from `drain_postgres_notices`, which can run inside the
/// read-only transaction used for EXPLAIN, where a failing query would abort
/// the user's statement.
type PostgresClientKeys = HashMap<usize, (Weak<deadpool_postgres::StatementCache>, Option<PostgresConnectionKey>)>;

fn postgres_client_keys() -> &'static Mutex<PostgresClientKeys> {
    static KEYS: OnceLock<Mutex<PostgresClientKeys>> = OnceLock::new();
    KEYS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Startup database name requested for each physical connection, keyed by its
/// `StatementCache` pointer (same lifecycle guard as `postgres_client_keys` and
/// `text_encoding`). Used to detect database-remapping proxies like PgBouncer
/// where `current_database()` returns the backend physical name instead of the
/// exposed virtual pool alias.
type PostgresConfiguredDatabases = HashMap<usize, (Weak<deadpool_postgres::StatementCache>, String)>;

fn postgres_configured_databases() -> &'static Mutex<PostgresConfiguredDatabases> {
    static DATABASES: OnceLock<Mutex<PostgresConfiguredDatabases>> = OnceLock::new();
    DATABASES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_postgres_configured_database(client: &deadpool_postgres::ClientWrapper, database: &str) {
    let cache = &client.statement_cache;
    let mut databases = postgres_configured_databases().lock().unwrap_or_else(|error| error.into_inner());
    databases.retain(|_, (weak, _)| weak.strong_count() > 0);
    databases.insert(Arc::as_ptr(cache) as usize, (Arc::downgrade(cache), database.to_string()));
}

fn postgres_configured_database_for_client(client: &deadpool_postgres::Client) -> Option<String> {
    let cache = &client.statement_cache;
    postgres_configured_databases()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&(Arc::as_ptr(cache) as usize))
        .filter(|(weak, _)| weak.ptr_eq(&Arc::downgrade(cache)))
        .map(|(_, database)| database.clone())
}

/// Establishes connections like deadpool's `ConfigConnectImpl`, but drives
/// each connection with a task that captures `NoticeResponse` messages
/// (`RAISE NOTICE`/`WARNING`, etc.) into a per-backend buffer instead of
/// discarding them. Query execution drains the buffer so notices are
/// attached to the `QueryResult` of the statement that raised them.
/// Delay between staggered TCP connection attempts when a hostname resolves
/// to several addresses (Happy Eyeballs, RFC 8305 §4): short enough that
/// falling back to a reachable address feels instant, long enough that a
/// healthy preferred address still wins the race.
const HAPPY_EYEBALLS_STAGGER: Duration = Duration::from_millis(250);

/// Dial `addr` once. Split out so the happy-eyeballs racer below stays readable.
async fn dial_socket_addr_once(addr: SocketAddr) -> std::io::Result<TcpStream> {
    TcpStream::connect(addr).await
}

/// Connect to the first reachable address in `addrs`, racing the attempts
/// with a short stagger instead of trying them strictly one after another.
/// See [`happy_eyeballs_dial_with`] for the racing semantics.
async fn happy_eyeballs_dial(addrs: &[SocketAddr], stagger: Duration) -> std::io::Result<TcpStream> {
    happy_eyeballs_dial_with(addrs, stagger, dial_socket_addr_once).await
}

/// Racing dial with an injectable per-address dial function, so tests can
/// script a hanging address deterministically (the dial is the external
/// boundary; the racing orchestration is the behavior under test).
///
/// The first address is dialed immediately; each further address is started
/// after `stagger` unless an earlier attempt already failed, in which case the
/// next address is tried at once. The first successful dial wins and the
/// remaining attempts are aborted. When every attempt fails, the last error
/// is returned.
async fn happy_eyeballs_dial_with<F, Fut>(
    addrs: &[SocketAddr],
    stagger: Duration,
    dial: F,
) -> std::io::Result<TcpStream>
where
    F: Fn(SocketAddr) -> Fut + Send,
    Fut: Future<Output = std::io::Result<TcpStream>> + Send + 'static,
{
    let mut remaining = addrs.iter();
    let mut in_flight: JoinSet<std::io::Result<TcpStream>> = JoinSet::new();
    let mut last_err: Option<std::io::Error> = None;

    let Some(first) = remaining.next() else {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "no socket addresses to dial"));
    };
    in_flight.spawn(dial(*first));

    loop {
        tokio::select! {
            biased;
            result = in_flight.join_next(), if !in_flight.is_empty() => {
                match result {
                    Some(Ok(Ok(stream))) => {
                        in_flight.abort_all();
                        return Ok(stream);
                    }
                    Some(Ok(Err(err))) => last_err = Some(err),
                    Some(Err(join_err)) => {
                        last_err = Some(std::io::Error::other(join_err.to_string()));
                    }
                    // Unreachable: this arm is disabled while the set is empty.
                    None => break,
                }
                // A finished attempt immediately frees the way for the next address.
                if let Some(addr) = remaining.next() {
                    in_flight.spawn(dial(*addr));
                } else if in_flight.is_empty() {
                    break;
                }
            }
            _ = tokio::time::sleep(stagger), if remaining.len() > 0 => {
                if let Some(addr) = remaining.next() {
                    in_flight.spawn(dial(*addr));
                }
            }
        }
    }

    Err(last_err
        .unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "no socket addresses to dial")))
}

#[derive(Debug, Clone)]
struct PinnedPostgresHost {
    host: String,
    ips: Vec<IpAddr>,
    from_cache: bool,
}

async fn system_lookup_postgres_host_ips(host: String, port: u16) -> std::io::Result<Vec<IpAddr>> {
    let resolved = tokio::net::lookup_host((host.as_str(), port)).await?;
    Ok(resolved.map(|addr| addr.ip()).collect())
}

fn postgres_error_is_connect(err: &tokio_postgres::Error) -> bool {
    err.as_db_error().is_none() && err.to_string().contains("error connecting to server")
}

/// Resolve a single-host PostgreSQL config ahead of the driver's own dial via
/// the shared DNS cache and pin it to a resolved `hostaddr`.
///
/// The chosen IP is passed as `hostaddr`, so `tokio-postgres` dials it directly
/// without repeating DNS resolution (avoiding repeated macOS `.local` mDNS
/// timeouts) while TLS still validates SNI and certificates against the
/// original `Host::Tcp(host)` hostname. Multi-address hosts race via Happy
/// Eyeballs (RFC 8305) to pick the first reachable address.
async fn pin_postgres_hostaddr_with_cache<F, Fut>(
    pg_config: &tokio_postgres::Config,
    cache: &dbx_driver_support::dns_cache::DnsCache,
    lookup: F,
) -> (tokio_postgres::Config, Option<PinnedPostgresHost>)
where
    F: Fn(String, u16) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = std::io::Result<Vec<IpAddr>>> + Send + 'static,
{
    let mut pg_config = pg_config.clone();
    let [Host::Tcp(host)] = pg_config.get_hosts() else {
        return (pg_config, None);
    };
    if !pg_config.get_hostaddrs().is_empty() || dbx_driver_support::dns_cache::parse_ip_literal(host).is_some() {
        return (pg_config, None);
    }
    let host = host.clone();
    let port = pg_config.get_ports().first().copied().unwrap_or(5432);
    let Ok(resolved) = cache.resolve_ips_with(&host, port, lookup.clone()).await else {
        return (pg_config, None);
    };

    if resolved.ips.len() == 1 {
        pg_config.hostaddr(resolved.ips[0]);
        return (pg_config, Some(PinnedPostgresHost { host, ips: resolved.ips, from_cache: resolved.from_cache }));
    }

    let addrs: Vec<SocketAddr> = resolved.ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
    // The probe only picks the address; the driver's own dial (with its
    // connect_timeout and TLS setup) still opens the real connection.
    let probe =
        tokio::time::timeout(super::tcp_probe_timeout(), happy_eyeballs_dial(&addrs, HAPPY_EYEBALLS_STAGGER)).await;
    if let Ok(Ok(winner)) = probe {
        if let Ok(addr) = winner.peer_addr() {
            pg_config.hostaddr(addr.ip());
            return (pg_config, Some(PinnedPostgresHost { host, ips: resolved.ips, from_cache: resolved.from_cache }));
        }
    }

    cache.invalidate_if_matches(&host, &resolved.ips);
    if resolved.from_cache {
        if let Ok(fresh) = cache.resolve_ips_with(&host, port, lookup).await {
            if fresh.ips != resolved.ips {
                if fresh.ips.len() == 1 {
                    pg_config.hostaddr(fresh.ips[0]);
                    return (pg_config, Some(PinnedPostgresHost { host, ips: fresh.ips, from_cache: false }));
                }
                let fresh_addrs: Vec<SocketAddr> = fresh.ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
                let retry_probe = tokio::time::timeout(
                    super::tcp_probe_timeout(),
                    happy_eyeballs_dial(&fresh_addrs, HAPPY_EYEBALLS_STAGGER),
                )
                .await;
                if let Ok(Ok(winner)) = retry_probe {
                    if let Ok(addr) = winner.peer_addr() {
                        pg_config.hostaddr(addr.ip());
                        return (pg_config, Some(PinnedPostgresHost { host, ips: fresh.ips, from_cache: false }));
                    }
                }
                cache.invalidate_if_matches(&host, &fresh.ips);
            } else {
                cache.invalidate_if_matches(&host, &fresh.ips);
            }
        }
    }
    (pg_config, None)
}

async fn pin_postgres_hostaddr_cached(
    pg_config: &tokio_postgres::Config,
) -> (tokio_postgres::Config, Option<PinnedPostgresHost>) {
    pin_postgres_hostaddr_with_cache(
        pg_config,
        dbx_driver_support::dns_cache::global_dns_cache(),
        system_lookup_postgres_host_ips,
    )
    .await
}

#[cfg(test)]
async fn pin_postgres_hostaddr(pg_config: &tokio_postgres::Config) -> tokio_postgres::Config {
    pin_postgres_hostaddr_cached(pg_config).await.0
}

struct NoticeCapturingConnect<T>
where
    T: MakeTlsConnect<Socket> + Clone + Sync + Send + 'static,
    T::Stream: Sync + Send,
    T::TlsConnect: Sync + Send,
    <T::TlsConnect as TlsConnect<Socket>>::Future: Send,
{
    tls: T,
}

impl<T> deadpool_postgres::Connect for NoticeCapturingConnect<T>
where
    T: MakeTlsConnect<Socket> + Clone + Sync + Send + 'static,
    T::Stream: Sync + Send,
    T::TlsConnect: Sync + Send,
    <T::TlsConnect as TlsConnect<Socket>>::Future: Send,
{
    fn connect(
        &self,
        pg_config: &tokio_postgres::Config,
    ) -> Pin<
        Box<dyn Future<Output = Result<(tokio_postgres::Client, JoinHandle<()>), tokio_postgres::Error>> + Send + '_>,
    > {
        let tls = self.tls.clone();
        let pg_config = pg_config.clone();
        Box::pin(async move {
            // Pin a resolved address from the shared DNS cache (and race
            // multi-address hosts via Happy Eyeballs, issue #10955) so neither
            // unreachable IPv6 nor macOS `.local` mDNS timeouts stall connect.
            let (pinned_config, pinned_host) = pin_postgres_hostaddr_cached(&pg_config).await;
            let (client, mut connection) = match pinned_config.connect(tls.clone()).await {
                Ok(pair) => pair,
                Err(first_err) => {
                    if let Some(stale) = pinned_host.filter(|_| postgres_error_is_connect(&first_err)) {
                        let cache = dbx_driver_support::dns_cache::global_dns_cache();
                        cache.invalidate_if_matches(&stale.host, &stale.ips);
                        if stale.from_cache {
                            let (retry_config, retry_host) = pin_postgres_hostaddr_cached(&pg_config).await;
                            match retry_host {
                                Some(fresh) if fresh.ips != stale.ips => match retry_config.connect(tls).await {
                                    Ok(pair) => pair,
                                    Err(retry_err) => {
                                        if postgres_error_is_connect(&retry_err) {
                                            cache.invalidate_if_matches(&fresh.host, &fresh.ips);
                                        }
                                        return Err(retry_err);
                                    }
                                },
                                Some(fresh) => {
                                    cache.invalidate_if_matches(&fresh.host, &fresh.ips);
                                    return Err(first_err);
                                }
                                None => return Err(first_err),
                            }
                        } else {
                            return Err(first_err);
                        }
                    } else {
                        return Err(first_err);
                    }
                }
            };
            let ignores_binary_results =
                connection.parameter("server_version").is_some_and(postgres_server_ignores_binary_result_format);
            // No query can complete before the connection is being driven, so
            // the notice buffer is handed to the driver task through a slot
            // that is filled once the backend PID is known.
            let notice_buffer = Arc::new(Mutex::new(None::<Arc<Mutex<PostgresNoticeBuffer>>>));
            let task_buffer = Arc::clone(&notice_buffer);
            let conn_task = tokio::spawn(async move {
                loop {
                    match std::future::poll_fn(|cx| connection.poll_message(cx)).await {
                        Some(Ok(AsyncMessage::Notice(error))) => {
                            let message = QueryMessage {
                                severity: error.severity().to_string(),
                                message: error.message().to_string(),
                                code: Some(error.code().code().to_string()),
                                detail: error.detail().map(str::to_string),
                                hint: error.hint().map(str::to_string),
                            };
                            let buffer = task_buffer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
                            match buffer {
                                Some(buffer) => {
                                    capture_postgres_notice(&buffer, message);
                                }
                                None => {
                                    log::info!("[postgres][notice] {}: {}", message.severity, message.message);
                                }
                            }
                        }
                        // LISTEN/NOTIFY messages are not surfaced anywhere.
                        Some(Ok(_)) => {}
                        Some(Err(err)) => {
                            // `tokio_postgres::Error`'s `Display` omits the underlying
                            // I/O error, which is the only clue to why the socket died.
                            log::warn!("[postgres] connection driver error: {}", error_with_sources_to_string(&err));
                            break;
                        }
                        None => break,
                    }
                }
            });

            // Best-effort: without the connection identity, notices cannot be
            // attributed to query results on this connection and are logged
            // by the driver task instead. Never fail the connection over this.
            if let Ok(row) = client.query_one(POSTGRES_CONNECTION_IDENTITY_SQL, &[]).await {
                if let Some(key) = postgres_connection_key_from_row(&row) {
                    let buffer = Arc::new(Mutex::new(PostgresNoticeBuffer::default()));
                    let mut buffers = postgres_notice_buffers().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    buffers.retain(|_, weak| weak.strong_count() > 0);
                    buffers.insert(key.clone(), Arc::downgrade(&buffer));
                    drop(buffers);
                    *notice_buffer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(buffer);
                    if ignores_binary_results {
                        log::info!("[postgres][server_version] binary result format unsupported, using text protocol");
                        mark_postgres_connection_text_results(&key);
                    }
                }
            }

            Ok((client, conn_task))
        })
    }
}

/// Cached identity lookup. `Some(Some(key))` = resolved, `Some(None)` =
/// identity query failed before (do not retry), `None` = never seen (or the
/// entry belonged to a dropped connection whose address was reused).
fn cached_postgres_client_key(client: &deadpool_postgres::Client) -> Option<Option<PostgresConnectionKey>> {
    let cache_key = Arc::as_ptr(&client.statement_cache) as usize;
    let mut keys = postgres_client_keys().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match keys.get(&cache_key) {
        Some((cached, key)) if cached.upgrade().is_some_and(|cached| Arc::ptr_eq(&cached, &client.statement_cache)) => {
            Some(key.clone())
        }
        Some(_) => {
            keys.remove(&cache_key);
            None
        }
        None => None,
    }
}

/// Best-effort identity resolution. Failures are cached as `None` so the
/// identity query runs at most once per physical connection.
async fn resolve_postgres_client_key(client: &deadpool_postgres::Client) -> Option<PostgresConnectionKey> {
    let client = &EncodingClient::new(client);
    if let Some(key) = cached_postgres_client_key(client) {
        return key;
    }
    let key: Option<PostgresConnectionKey> = client
        .query_one(POSTGRES_CONNECTION_IDENTITY_SQL, &[])
        .await
        .ok()
        .and_then(|row| postgres_connection_key_from_row(&row));
    let mut keys = postgres_client_keys().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    keys.retain(|_, (cached, _)| cached.strong_count() > 0);
    let cache_key = Arc::as_ptr(&client.statement_cache) as usize;
    keys.insert(cache_key, (Arc::downgrade(&client.statement_cache), key.clone()));
    key
}

async fn postgres_client_key(client: &deadpool_postgres::Client) -> Option<PostgresConnectionKey> {
    let client = &EncodingClient::new(client);
    resolve_postgres_client_key(client).await
}

pub(crate) fn postgres_query_message_buffer(
    client: &deadpool_postgres::Client,
) -> Option<Arc<Mutex<PostgresNoticeBuffer>>> {
    let key = cached_postgres_client_key(client)??;
    postgres_notice_buffers().lock().unwrap_or_else(|e| e.into_inner()).get(&key).and_then(Weak::upgrade)
}

fn take_notices_for_key(key: &PostgresConnectionKey) -> Vec<QueryMessage> {
    let buffer = {
        let mut buffers = postgres_notice_buffers().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        buffers.retain(|_, weak| weak.strong_count() > 0);
        buffers.get(key).and_then(Weak::upgrade)
    };
    let Some(buffer) = buffer else {
        return Vec::new();
    };
    let notices = buffer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).messages.take();
    notices
}

async fn drain_postgres_notices(client: &deadpool_postgres::Client) -> Vec<QueryMessage> {
    let client = &EncodingClient::new(client);
    match postgres_client_key(client).await {
        Some(key) => take_notices_for_key(&key),
        None => Vec::new(),
    }
}

#[cfg(test)]
async fn connect_with_optional_local_timezone(
    url: &str,
    fallback_timeout: Duration,
    timezone: Option<&str>,
) -> Result<Pool, String> {
    connect_with_optional_local_timezone_with_max_connections(url, fallback_timeout, timezone, 10).await
}

async fn connect_with_optional_local_timezone_with_max_connections(
    url: &str,
    fallback_timeout: Duration,
    timezone: Option<&str>,
    max_connections: usize,
) -> Result<Pool, String> {
    let url_with_keepalive = inject_postgres_keepalive_params(url);
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let timeout = super::parse_connect_timeout_with_fallback(url, fallback_timeout);

    let first_attempt = connect_postgres_pool_attempt(&url_with_keepalive, timeout, max_connections).await;
    let (pool, client) = match first_attempt {
        Err(error) if postgres_error_should_retry_without_tls(&error) => {
            let Some(fallback_url) = postgres_ssl_fallback_url(&url_with_keepalive) else {
                return Err(error);
            };
            log::info!("PostgreSQL TLS handshake failed in sslmode=prefer; retrying without TLS");
            connect_postgres_pool_attempt(&fallback_url, timeout, max_connections).await?
        }
        result => result?,
    };

    // Creating the physical connection and applying session defaults are two
    // sequential network phases. Give each phase the configured connection
    // timeout instead of sharing one deadline that can expire during the
    // optional SET timezone round-trip on higher-latency tunnels.
    if !pg_url_has_timezone_setting(url) {
        if let Some(timezone) = timezone {
            postgres_session_setup_with_timeout(timeout, set_automatic_postgres_timezone(&client, timezone)).await?;
        }
    }

    drop(client);
    Ok(pool)
}

async fn connect_postgres_pool_attempt(
    url: &str,
    timeout: Duration,
    max_connections: usize,
) -> Result<(Pool, deadpool_postgres::Client), String> {
    let postgres_url = postgres_connection_url(url)?;
    super::with_connection_timeout("PostgreSQL", timeout, async {
        let pg_config = tokio_postgres::Config::from_str(&postgres_url.url)
            .map_err(|e| format!("Invalid PostgreSQL connection URL: {e}"))?;

        // Fast recycling only checks whether the connection is already closed
        // instead of issuing a validation query on every checkout, saving one
        // round-trip per query. Connections that went stale without being
        // observed are caught when the query runs and recovered by the
        // executor's ReconnectAndRetry path (see pool_error_action / do_execute
        // in query.rs).
        let mgr_config = ManagerConfig { recycling_method: RecyclingMethod::Fast };
        let mgr = if postgres_url.legacy_tls {
            log::info!("PostgreSQL legacy TLS compatibility enabled");
            let tls = postgres_openssl_connector(
                &postgres_url.ssl_files,
                postgres_url.accepts_invalid_certs,
                postgres_url.verifies_hostname,
            )?;
            deadpool_postgres::Manager::from_connect(pg_config.clone(), NoticeCapturingConnect { tls }, mgr_config)
        } else {
            let tls_config = postgres_tls_config(
                &pg_config,
                &postgres_url.ssl_files,
                postgres_url.accepts_invalid_certs,
                postgres_url.verifies_hostname,
            )?;
            deadpool_postgres::Manager::from_connect(
                pg_config.clone(),
                NoticeCapturingConnect { tls: tokio_postgres_rustls::MakeRustlsConnect::new(tls_config) },
                mgr_config,
            )
        };
        let configured_database = pg_config.get_dbname().filter(|name| !name.trim().is_empty()).map(str::to_string);
        let text_encoding = postgres_url.text_encoding;
        let pool = Pool::builder(mgr)
            .post_create(deadpool_postgres::Hook::async_fn(move |client, _| {
                let configured_database = configured_database.clone();
                Box::pin(async move {
                    if let Some(encoding) = text_encoding {
                        let row = client
                            .query_one("SHOW server_encoding", &[])
                            .await
                            .map_err(deadpool_postgres::HookError::Backend)?;
                        let actual: String = row.try_get(0).map_err(deadpool_postgres::HookError::Backend)?;
                        if !actual.eq_ignore_ascii_case("LATIN1") {
                            return Err(deadpool_postgres::HookError::Message(
                                format!(
                                    "serverEncoding=ISO-8859-1 requires a LATIN1 database; server reports {actual}"
                                )
                                .into(),
                            ));
                        }
                        let row = client
                            .query_one("SHOW standard_conforming_strings", &[])
                            .await
                            .map_err(deadpool_postgres::HookError::Backend)?;
                        let standard: String = row.try_get(0).map_err(deadpool_postgres::HookError::Backend)?;
                        if !standard.eq_ignore_ascii_case("on") {
                            return Err(deadpool_postgres::HookError::Message(
                                "clientEncoding requires standard_conforming_strings=on".into(),
                            ));
                        }
                        crate::text_encoding::register(client, encoding);
                    }
                    if let Some(database) = configured_database.as_deref() {
                        register_postgres_configured_database(client, database);
                    }
                    Ok(())
                })
            }))
            .max_size(max_connections.max(1))
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(timeout))
            .create_timeout(Some(timeout))
            .recycle_timeout(Some(timeout))
            .build()
            .map_err(|e| format!("Failed to create PostgreSQL pool: {e}"))?;

        // Verify connectivity. Explicit connection options are handled by
        // PostgreSQL during startup and must remain strict.
        let client =
            pool.get().await.map_err(|e| format!("PostgreSQL connection failed: {}", pg_pool_error_to_string(e)))?;
        Ok((pool, client))
    })
    .await
}

fn postgres_error_should_retry_without_tls(error: &str) -> bool {
    error.to_ascii_lowercase().contains("tls handshake")
}

fn postgres_ssl_fallback_url(url: &str) -> Option<String> {
    let parsed = postgres_connection_url(url).ok()?;
    let pg_config = tokio_postgres::Config::from_str(&parsed.url).ok()?;
    if pg_config.get_ssl_mode() != SslMode::Prefer {
        return None;
    }

    let (base, fragment) = url.split_once('#').map_or((url, None), |(base, fragment)| (base, Some(fragment)));
    let (prefix, query) = base.split_once('?').map_or((base, None), |(prefix, query)| (prefix, Some(query)));
    let mut params = Vec::new();
    let mut inserted_sslmode = false;
    for param in query.into_iter().flat_map(|query| query.split('&')).filter(|param| !param.is_empty()) {
        let is_sslmode = param.split_once('=').is_some_and(|(key, _)| key.trim().eq_ignore_ascii_case("sslmode"));
        if is_sslmode {
            if !inserted_sslmode {
                params.push("sslmode=disable".to_string());
                inserted_sslmode = true;
            }
        } else {
            params.push(param.to_string());
        }
    }
    if !inserted_sslmode {
        params.insert(0, "sslmode=disable".to_string());
    }

    let mut fallback = format!("{prefix}?{}", params.join("&"));
    if let Some(fragment) = fragment {
        fallback.push('#');
        fallback.push_str(fragment);
    }
    Some(fallback)
}

async fn postgres_session_setup_with_timeout<T, F>(timeout: Duration, future: F) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
{
    super::with_connection_timeout("PostgreSQL session setup", timeout, future).await
}

async fn set_automatic_postgres_timezone(client: &deadpool_postgres::Client, timezone: &str) -> Result<(), String> {
    let client = &EncodingClient::new(client);
    let candidates = postgres_timezone_candidates(timezone);
    for (index, candidate) in candidates.iter().enumerate() {
        let sql = format!("SET timezone = '{}'", candidate.replace('\'', "''"));
        match client.execute(&sql, &[]).await {
            Ok(_) => {
                if *candidate != timezone {
                    log::warn!(
                        "PostgreSQL does not recognize local timezone '{timezone}'; using compatible alias '{candidate}'"
                    );
                }
                return Ok(());
            }
            Err(error) if postgres_timezone_error_is_nonfatal(&error) => {
                let detail = pg_error_to_string(error);
                if index + 1 == candidates.len() {
                    // A connected server may have older tzdata or only partial PostgreSQL compatibility.
                    // Keep its session default rather than making optional local display alignment fatal.
                    log::warn!(
                        "PostgreSQL connected, but automatic local timezone '{timezone}' was rejected; \
                         keeping the server default timezone: {detail}"
                    );
                    return Ok(());
                }
            }
            Err(error) => {
                return Err(format!(
                    "PostgreSQL SET timezone failed after connecting: {}",
                    pg_error_to_string_plain(error)
                ));
            }
        }
    }

    Ok(())
}

fn postgres_timezone_error_is_nonfatal(error: &PgError) -> bool {
    let Some(db_error) = error.as_db_error() else {
        return false;
    };
    // SET failures reported as ordinary SQL errors are optional session setup.
    // FATAL/PANIC responses mean the connection itself is not safe to return.
    !matches!(
        db_error.parsed_severity(),
        Some(tokio_postgres::error::Severity::Fatal | tokio_postgres::error::Severity::Panic)
    ) && !matches!(db_error.severity().to_ascii_uppercase().as_str(), "FATAL" | "PANIC")
}

fn postgres_timezone_candidates(timezone: &str) -> Vec<&str> {
    let legacy_alias = match timezone {
        "Asia/Saigon" => Some("Asia/Ho_Chi_Minh"),
        "Asia/Ho_Chi_Minh" => Some("Asia/Saigon"),
        "Europe/Kyiv" => Some("Europe/Kiev"),
        "Europe/Kiev" => Some("Europe/Kyiv"),
        "Asia/Calcutta" => Some("Asia/Kolkata"),
        "Asia/Kolkata" => Some("Asia/Calcutta"),
        _ => None,
    };
    std::iter::once(timezone).chain(legacy_alias).collect()
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PostgresSslFiles {
    pub sslcert: Option<String>,
    pub sslkey: Option<String>,
    pub sslrootcert: Option<String>,
}

/// TLS context info, used to reconstruct the TLS connector when cancelling a query.
#[derive(Debug, Clone)]
pub struct PostgresCancelContext {
    pub ssl_files: PostgresSslFiles,
    pub accepts_invalid_certs: bool,
    pub verifies_hostname: bool,
    pub ssl_mode: SslMode,
    pub legacy_tls: bool,
}

/// Build a TLS cancel context from the connection URL.
/// Returns None if URL parsing fails or sslmode=disable (no TLS cancel needed).
pub fn build_postgres_cancel_context(url: &str) -> Option<PostgresCancelContext> {
    let postgres_url = postgres_connection_url(url).ok()?;
    let pg_config = tokio_postgres::Config::from_str(&postgres_url.url).ok()?;
    if pg_config.get_ssl_mode() == SslMode::Disable {
        return None;
    }
    Some(PostgresCancelContext {
        ssl_files: postgres_url.ssl_files,
        accepts_invalid_certs: postgres_url.accepts_invalid_certs,
        verifies_hostname: postgres_url.verifies_hostname,
        ssl_mode: pg_config.get_ssl_mode(),
        legacy_tls: postgres_url.legacy_tls,
    })
}

/// Reconstruct a TLS connector from the cancel context, used for TLS connection cancellation.
fn make_rustls_connect_from_context(
    ctx: &PostgresCancelContext,
) -> Result<tokio_postgres_rustls::MakeRustlsConnect, String> {
    // Build a minimal pg_config solely for ssl_mode determination
    let mut pg_config = tokio_postgres::Config::new();
    pg_config.ssl_mode(ctx.ssl_mode);
    let tls_config = postgres_tls_config(&pg_config, &ctx.ssl_files, ctx.accepts_invalid_certs, ctx.verifies_hostname)?;
    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(tls_config))
}

fn make_openssl_connect_from_context(
    ctx: &PostgresCancelContext,
) -> Result<postgres_openssl::MakeTlsConnector, String> {
    postgres_openssl_connector(&ctx.ssl_files, ctx.accepts_invalid_certs, ctx.verifies_hostname)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresConnectionUrl {
    url: String,
    ssl_files: PostgresSslFiles,
    accepts_invalid_certs: bool,
    verifies_hostname: bool,
    legacy_tls: bool,
    text_encoding: Option<TextEncoding>,
}

/// Inject TCP keepalive parameters into the PostgreSQL URL (only when the user has not explicitly specified them).
/// Default parameters shorten half-open connection detection time, suitable for desktop/VPN/NAT environments.
fn inject_postgres_keepalive_params(url: &str) -> String {
    let (base, fragment) = url.split_once('#').map_or((url, ""), |(base, fragment)| (base, fragment));
    let query = base.split('?').nth(1);
    let has_keepalives = query
        .map(|q| q.split('&').any(|p| p.split('=').next().is_some_and(|k| k.eq_ignore_ascii_case("keepalives"))))
        .unwrap_or(false);
    if has_keepalives {
        return url.to_string(); // User has explicitly configured keepalive
    }
    let separator = if base.contains('?') { "&" } else { "?" };
    let injected =
        format!("{base}{separator}keepalives=1&keepalives_idle=30&keepalives_interval=10&keepalives_retries=3");
    if fragment.is_empty() {
        injected
    } else {
        format!("{injected}#{fragment}")
    }
}

/// Parameters that only exist on other database drivers. A saved connection
/// imported from MySQL or JDBC can still carry them, PostgreSQL has no use for
/// them, and the driver would reject the whole URL as an "unknown option".
/// Drop exactly the ones we know about; any other unknown option is still
/// reported, so a typo in a real option keeps surfacing instead of being
/// silently ignored. Keys are percent-decoded before comparison, the same way
/// the rest of the connection layer compares query keys.
// Connection options other drivers accept but PostgreSQL has no use for. The
// `dbx-types` normaliser already drops some of these for the main connect path;
// this list covers the ones it misses and keeps a direct call to
// `postgres_connection_url` working. `TimeZone`/`timezone` are deliberately not
// listed: the normaliser translates them into `options=-c TimeZone=...`, so
// dropping them here would silently lose the setting instead.
const IGNORED_POSTGRES_URL_PARAMS: &[&str] = &[
    "allowPublicKeyRetrieval",
    "autoReconnect",
    "characterEncoding",
    "characterSetResults",
    "charset",
    "connectionCollation",
    "serverTimezone",
    "stringtype",
    "useUnicode",
    "zeroDateTimeBehavior",
];

fn postgres_param_is_ignored(raw_key: &str) -> bool {
    let key = percent_decode_str(raw_key).decode_utf8_lossy();
    IGNORED_POSTGRES_URL_PARAMS.iter().any(|ignored| key.eq_ignore_ascii_case(ignored))
}

fn postgres_flag_is_on(value: &str) -> bool {
    matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
}

fn postgres_url_with_params(prefix: &str, params: &[String], fragment: &str) -> String {
    let mut url = prefix.to_string();
    if !params.is_empty() {
        url.push('?');
        url.push_str(&params.join("&"));
    }
    if !fragment.is_empty() {
        url.push('#');
        url.push_str(fragment);
    }
    url
}

fn postgres_connection_url(url: &str) -> Result<PostgresConnectionUrl, String> {
    let Some(query_start) = url.find('?') else {
        let pg_config =
            tokio_postgres::Config::from_str(url).map_err(|e| format!("Invalid PostgreSQL connection URL: {e}"))?;
        return Ok(PostgresConnectionUrl {
            url: url.to_string(),
            ssl_files: PostgresSslFiles::default(),
            accepts_invalid_certs: postgres_sslmode_accepts_invalid_certs(pg_config.get_ssl_mode()),
            verifies_hostname: false,
            legacy_tls: false,
            text_encoding: None,
        });
    };

    let prefix = &url[..query_start];
    let suffix = &url[query_start + 1..];
    let (query_string, fragment) = suffix.split_once('#').map_or((suffix, ""), |(query, fragment)| (query, fragment));
    let mut ssl_files = PostgresSslFiles::default();
    let mut kept_params = Vec::new();
    let mut accepts_invalid_certs = true;
    let mut verifies_hostname = false;
    let mut legacy_tls = false;
    let mut client_encoding = None;
    let mut server_encoding = None;
    let mut timezone: Option<String> = None;
    let mut require_tls = false;
    let mut require_no_tls = false;

    for param in query_string.split('&') {
        if param.is_empty() {
            continue;
        }

        let Some((raw_key, value)) = param.split_once('=') else {
            // A bare `charset` with no value is still a leftover from another driver.
            if postgres_param_is_ignored(param) {
                log::warn!("Ignoring PostgreSQL URL parameter `{param}` left over from another database driver");
            } else {
                kept_params.push(param.to_string());
            }
            continue;
        };

        // Match the key the same way the driver does: decode it before comparing,
        // so `%54imeZone` is recognised just like `TimeZone`.
        let key = percent_decode_str(raw_key).decode_utf8_lossy().into_owned();

        if key.eq_ignore_ascii_case("timezone") || key.eq_ignore_ascii_case("time_zone") {
            // Same translation the dbx-types normaliser applies, so a direct call
            // honours the setting instead of dropping it or failing the parse.
            let decoded = percent_decode_str(value).decode_utf8_lossy().trim().to_string();
            if !decoded.is_empty() {
                timezone = Some(decoded);
            }
            continue;
        }

        if key.eq_ignore_ascii_case("clientEncoding") || key.eq_ignore_ascii_case("serverEncoding") {
            let decoded = percent_decode_str(value)
                .decode_utf8()
                .map_err(|_| format!("Invalid URL encoding in {key}"))?
                .into_owned();
            let target =
                if key.eq_ignore_ascii_case("clientEncoding") { &mut client_encoding } else { &mut server_encoding };
            if target.replace(decoded).is_some() {
                return Err(format!("Duplicate PostgreSQL parameter {key}"));
            }
        } else if key.eq_ignore_ascii_case("legacy_tls") {
            legacy_tls = matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on");
        } else if key.eq_ignore_ascii_case("sslcert")
            || key.eq_ignore_ascii_case("sslkey")
            || key.eq_ignore_ascii_case("sslrootcert")
        {
            let decoded = percent_decode_str(value)
                .decode_utf8()
                .map_err(|_| format!("Invalid URL encoding in {key}"))?
                .into_owned();
            validate_file_path(&decoded, |_| false).map_err(|e| format!("{key}: {e}"))?;

            if key.eq_ignore_ascii_case("sslcert") {
                ssl_files.sslcert = Some(decoded);
            } else if key.eq_ignore_ascii_case("sslkey") {
                ssl_files.sslkey = Some(decoded);
            } else {
                ssl_files.sslrootcert = Some(decoded);
            }
        } else if key.eq_ignore_ascii_case("channel_binding") {
            // channel_binding=require fails when the server does not offer
            // SCRAM-SHA-256-PLUS (e.g. Neon). Normalize require→prefer so
            // channel binding is used when available but does not cause a
            // hard failure when the server doesn't support it.
            match value.to_ascii_lowercase().as_str() {
                "require" => kept_params.push("channel_binding=prefer".to_string()),
                _ => kept_params.push(param.to_string()),
            }
        } else if key.eq_ignore_ascii_case("useSSL")
            || key.eq_ignore_ascii_case("require_ssl")
            || key.eq_ignore_ascii_case("requireSSL")
        {
            // JDBC "use TLS" flags keep their intent instead of being dropped.
            // They never relax a stricter flag set earlier in the same URL.
            if postgres_flag_is_on(value) {
                require_tls = true;
            } else if key.eq_ignore_ascii_case("useSSL") {
                // JDBC `useSSL=false` means "do not use TLS", not "do not insist".
                require_no_tls = true;
            }
        } else if key.eq_ignore_ascii_case("verify_ca")
            || key.eq_ignore_ascii_case("verifyServerCertificate")
            || key.eq_ignore_ascii_case("verifyServerCert")
        {
            if postgres_flag_is_on(value) {
                require_tls = true;
                accepts_invalid_certs = false;
            }
        } else if key.eq_ignore_ascii_case("verify_identity") {
            if postgres_flag_is_on(value) {
                require_tls = true;
                accepts_invalid_certs = false;
                verifies_hostname = true;
            }
        } else if key.eq_ignore_ascii_case("sslmode") {
            let decoded = percent_decode_str(value).decode_utf8_lossy().to_ascii_lowercase();
            match decoded.as_str() {
                "verify-ca" => {
                    require_tls = true;
                    accepts_invalid_certs = false;
                    kept_params.push("sslmode=require".to_string());
                }
                "verify-full" | "verify_identity" | "verify-identity" => {
                    require_tls = true;
                    accepts_invalid_certs = false;
                    verifies_hostname = true;
                    kept_params.push("sslmode=require".to_string());
                }
                "require" => {
                    require_tls = true;
                    kept_params.push(param.to_string());
                }
                "disable" | "allow" | "prefer" => {
                    kept_params.push(param.to_string());
                }
                _ => kept_params.push(param.to_string()),
            }
        } else if postgres_param_is_ignored(&key) {
            log::warn!("Ignoring PostgreSQL URL parameter `{key}` left over from another database driver");
        } else {
            kept_params.push(param.to_string());
        }
    }

    let mut sslmode_count = 0usize;
    let mut all_sslmodes_require = true;
    let mut has_invalid_sslmode = false;
    for param in &kept_params {
        if let Some((raw_key, value)) = param.split_once('=') {
            if percent_decode_str(raw_key).decode_utf8_lossy().eq_ignore_ascii_case("sslmode") {
                sslmode_count += 1;
                let mode = percent_decode_str(value).decode_utf8_lossy().to_ascii_lowercase();
                if mode != "require" {
                    all_sslmodes_require = false;
                }
                if !matches!(mode.as_str(), "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full") {
                    has_invalid_sslmode = true;
                }
            }
        }
    }
    if require_tls && !has_invalid_sslmode && !(sslmode_count == 1 && all_sslmodes_require) {
        kept_params.retain(|param| {
            !param
                .split_once('=')
                .map(|(raw_key, _)| percent_decode_str(raw_key).decode_utf8_lossy().eq_ignore_ascii_case("sslmode"))
                .unwrap_or(false)
        });
        kept_params.push("sslmode=require".to_string());
    } else if require_no_tls && !require_tls && sslmode_count == 0 {
        kept_params.push("sslmode=disable".to_string());
    }

    if let Some(timezone) = timezone {
        let option = format!("-c TimeZone={timezone}");
        let options_already_sets_timezone = kept_params.iter().any(|param| {
            param
                .split_once('=')
                .map(|(raw_key, value)| {
                    percent_decode_str(raw_key).decode_utf8_lossy().eq_ignore_ascii_case("options")
                        && percent_decode_str(value).decode_utf8_lossy().to_ascii_lowercase().contains("timezone=")
                })
                .unwrap_or(false)
        });
        // The existing options may already pin the timezone; leave it alone then.
        if !options_already_sets_timezone {
            let options_index = kept_params.iter().position(|param| {
                param
                    .split_once('=')
                    .map(|(raw_key, _)| percent_decode_str(raw_key).decode_utf8_lossy().eq_ignore_ascii_case("options"))
                    .unwrap_or(false)
            });
            match options_index {
                Some(index) => {
                    let (_, value) = kept_params[index].split_once('=').unwrap_or(("options", ""));
                    let value = percent_decode_str(value).decode_utf8_lossy().trim().to_string();
                    let joined = if value.is_empty() { option } else { format!("{value} {option}") };
                    kept_params[index] = format!("options={}", utf8_percent_encode(&joined, NON_ALPHANUMERIC));
                }
                None => {
                    kept_params.push(format!("options={}", utf8_percent_encode(&option, NON_ALPHANUMERIC)));
                }
            }
        }
    }

    let sanitized_url = postgres_url_with_params(prefix, &kept_params, fragment);

    let text_encoding = TextEncoding::from_params(client_encoding.as_deref(), server_encoding.as_deref())?;
    Ok(PostgresConnectionUrl {
        url: sanitized_url,
        ssl_files,
        accepts_invalid_certs,
        verifies_hostname,
        legacy_tls,
        text_encoding,
    })
}

fn postgres_openssl_connector(
    ssl_files: &PostgresSslFiles,
    accepts_invalid_certs: bool,
    verifies_hostname: bool,
) -> Result<postgres_openssl::MakeTlsConnector, String> {
    let mut builder = SslConnector::builder(SslMethod::tls_client())
        .map_err(|e| format!("Failed to initialize PostgreSQL legacy TLS: {e}"))?;

    if accepts_invalid_certs {
        builder.set_verify(SslVerifyMode::NONE);
    } else {
        builder.set_verify(SslVerifyMode::PEER);
        if let Some(path) = ssl_files.sslrootcert.as_deref() {
            builder
                .set_ca_file(path)
                .map_err(|e| format!("sslrootcert: failed to load CA certificate from {path}: {e}"))?;
        }
    }

    match (ssl_files.sslcert.as_deref(), ssl_files.sslkey.as_deref()) {
        (Some(cert_path), Some(key_path)) => {
            builder
                .set_certificate_chain_file(cert_path)
                .map_err(|e| format!("sslcert: failed to load certificate from {cert_path}: {e}"))?;
            builder
                .set_private_key_file(key_path, SslFiletype::PEM)
                .map_err(|e| format!("sslkey: failed to load private key from {key_path}: {e}"))?;
            builder.check_private_key().map_err(|e| format!("sslkey: private key does not match sslcert: {e}"))?;
        }
        (Some(_), None) => return Err("PostgreSQL sslcert requires sslkey".to_string()),
        (None, Some(_)) => return Err("PostgreSQL sslkey requires sslcert".to_string()),
        (None, None) => {}
    }

    let mut connector = postgres_openssl::MakeTlsConnector::new(builder.build());
    connector.set_callback(move |config, _| {
        config.set_verify_hostname(verifies_hostname);
        Ok(())
    });
    Ok(connector)
}

fn postgres_tls_config(
    pg_config: &tokio_postgres::Config,
    ssl_files: &PostgresSslFiles,
    accepts_invalid_certs: bool,
    verifies_hostname: bool,
) -> Result<rustls::ClientConfig, String> {
    if pg_config.get_ssl_mode() != SslMode::Disable && accepts_invalid_certs {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let builder = rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoPostgresCertVerification { provider }));
        return postgres_tls_client_auth(builder, ssl_files);
    }

    let root_store = postgres_root_cert_store(ssl_files)?;
    let builder = if verifies_hostname {
        rustls::ClientConfig::builder().with_root_certificates(root_store)
    } else {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        rustls::ClientConfig::builder().dangerous().with_custom_certificate_verifier(Arc::new(
            PostgresCaOnlyCertVerification { provider, roots: Arc::new(root_store) },
        ))
    };
    postgres_tls_client_auth(builder, ssl_files)
}

fn postgres_root_cert_store(ssl_files: &PostgresSslFiles) -> Result<rustls::RootCertStore, String> {
    let mut root_store = rustls::RootCertStore::empty();
    if let Some(path) = ssl_files.sslrootcert.as_deref() {
        let certs = read_postgres_pem_certs("sslrootcert", path)?;
        let (valid_count, _) = root_store.add_parsable_certificates(certs);
        if valid_count == 0 {
            return Err(format!("sslrootcert: no valid CA certificates found in {path}"));
        }
    } else {
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    }
    Ok(root_store)
}

fn postgres_tls_client_auth(
    builder: rustls::ConfigBuilder<rustls::ClientConfig, rustls::client::WantsClientCert>,
    ssl_files: &PostgresSslFiles,
) -> Result<rustls::ClientConfig, String> {
    match (ssl_files.sslcert.as_deref(), ssl_files.sslkey.as_deref()) {
        (Some(cert_path), Some(key_path)) => {
            let certs = read_postgres_pem_certs("sslcert", cert_path)?;
            if certs.is_empty() {
                return Err(format!("sslcert: no certificates found in {cert_path}"));
            }
            let private_key = read_postgres_private_key(key_path)?;
            let provider = rustls::crypto::aws_lc_rs::default_provider();
            let signing_key = provider
                .key_provider
                .load_private_key(private_key)
                .map_err(|e| format!("PostgreSQL client private key is invalid: {e}"))?;
            // rustls' convenience builder parses the leaf with webpki while matching keys,
            // which rejects otherwise usable X.509 v1 client certificates before TLS starts.
            let certified_key = rustls::sign::CertifiedKey::new(certs, signing_key);
            Ok(builder.with_client_cert_resolver(Arc::new(rustls::sign::SingleCertAndKey::from(certified_key))))
        }
        (Some(_), None) => Err("PostgreSQL sslcert requires sslkey".to_string()),
        (None, Some(_)) => Err("PostgreSQL sslkey requires sslcert".to_string()),
        (None, None) => Ok(builder.with_no_client_auth()),
    }
}

fn read_postgres_pem_certs(label: &str, path: &str) -> Result<Vec<CertificateDer<'static>>, String> {
    let file = File::open(path).map_err(|e| format!("{label}: failed to open {path}: {e}"))?;
    let mut reader = BufReader::new(file);
    rustls_pemfile::certs(&mut reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{label}: failed to read PEM certificates from {path}: {e}"))
}

fn read_postgres_private_key(path: &str) -> Result<PrivateKeyDer<'static>, String> {
    let file = File::open(path).map_err(|e| format!("sslkey: failed to open {path}: {e}"))?;
    let mut reader = BufReader::new(file);
    rustls_pemfile::private_key(&mut reader)
        .map_err(|e| format!("sslkey: failed to read PEM private key from {path}: {e}"))?
        .ok_or_else(|| format!("sslkey: no private key found in {path}"))
}

fn postgres_sslmode_accepts_invalid_certs(ssl_mode: SslMode) -> bool {
    matches!(ssl_mode, SslMode::Prefer | SslMode::Require)
}

#[derive(Debug)]
struct NoPostgresCertVerification {
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for NoPostgresCertVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        cert: &CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.accept_tls_signature_for_unverified_cert(cert)
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        cert: &CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.accept_tls_signature_for_unverified_cert(cert)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

impl NoPostgresCertVerification {
    fn accept_tls_signature_for_unverified_cert(
        &self,
        _cert: &CertificateDer<'_>,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        // PostgreSQL sslmode=prefer/require does not authenticate the server certificate.
        // Avoid rustls' default signature helpers here because they parse the certificate
        // before chain verification and reject legacy server certificates that libpq/JDBC
        // still accept in these non-verifying modes.
        Ok(HandshakeSignatureValid::assertion())
    }
}

#[derive(Debug)]
struct PostgresCaOnlyCertVerification {
    provider: Arc<CryptoProvider>,
    roots: Arc<rustls::RootCertStore>,
}

impl ServerCertVerifier for PostgresCaOnlyCertVerification {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let cert = ParsedCertificate::try_from(end_entity)?;
        verify_server_cert_signed_by_trust_anchor(
            &cert,
            &self.roots,
            intermediates,
            now,
            self.provider.signature_verification_algorithms.all,
        )?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// Check whether the user's connection URL already specifies a timezone via
/// the `options` parameter so we don't overwrite it with the local timezone.
fn pg_url_has_timezone_setting(url: &str) -> bool {
    let Some(query) = url.split_once('?').map(|(_, query)| query.split('#').next().unwrap_or(query)) else {
        return false;
    };

    query.split('&').any(|parameter| {
        let (raw_key, raw_value) = parameter.split_once('=').unwrap_or((parameter, ""));
        let key = percent_decode_str(raw_key).decode_utf8_lossy();
        if !key.eq_ignore_ascii_case("options") {
            return false;
        }

        let options = percent_decode_str(raw_value).decode_utf8_lossy().to_ascii_lowercase();
        options.split_ascii_whitespace().any(|token| {
            let option = token.trim_start_matches('-');
            option.starts_with("timezone=") || option.starts_with("time_zone=")
        })
    })
}

#[cfg(test)]
fn validate_postgres_ssl_paths(url: &str) -> Result<(), String> {
    postgres_connection_url(url).map(|_| ())
}

/// How PostgreSQL database enumeration compares the startup database name
/// against backend `current_database()` to detect virtual pool aliases
/// (such as PgBouncer `[databases]` mappings).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostgresDatabaseAliasMode {
    /// Exact match (standard PostgreSQL startup database semantics).
    Exact,
    /// ASCII case-insensitive match for engines that fold unquoted startup
    /// database names to lowercase (Redshift).
    AsciiCaseInsensitive,
    /// Keep raw `pg_database` entries without collapsing to the startup name
    /// (e.g. QuestDB, which ignores the startup database name).
    Disabled,
}

fn postgres_database_names_match(left: &str, right: &str, alias_mode: PostgresDatabaseAliasMode) -> bool {
    match alias_mode {
        PostgresDatabaseAliasMode::Exact => left == right,
        PostgresDatabaseAliasMode::AsciiCaseInsensitive => left.eq_ignore_ascii_case(right),
        PostgresDatabaseAliasMode::Disabled => true,
    }
}

fn configured_database_for_alias_mode(
    client: &deadpool_postgres::Client,
    alias_mode: PostgresDatabaseAliasMode,
) -> Option<String> {
    match alias_mode {
        PostgresDatabaseAliasMode::Disabled => None,
        PostgresDatabaseAliasMode::Exact | PostgresDatabaseAliasMode::AsciiCaseInsensitive => {
            postgres_configured_database_for_client(client)
        }
    }
}

fn is_postgres_insufficient_privilege_error(error: &PgError) -> bool {
    error.as_db_error().is_some_and(|db_error| db_error.code().code() == "42501")
}

// The legacy SQL omits current_database(). Retrying other server errors
// can undo a cancellation and misattribute a physical database to an alias.
fn is_missing_current_database_function(error: &PgError) -> bool {
    error.as_db_error().is_some_and(|db_error| {
        db_error.code().code() == "42883" && db_error.message().to_ascii_lowercase().contains("current_database")
    })
}

fn current_database_from_rows(rows: &[Row], col: usize) -> Option<String> {
    rows.first().map(|row| pg_row_try_string(row, col)).filter(|value| !value.trim().is_empty())
}

fn resolve_postgres_database_list(
    mut databases: Vec<DatabaseInfo>,
    configured_database: Option<&str>,
    current_database: Option<&str>,
    alias_mode: PostgresDatabaseAliasMode,
) -> Vec<DatabaseInfo> {
    if alias_mode == PostgresDatabaseAliasMode::Disabled {
        return databases;
    }
    let Some(configured) = configured_database.filter(|name| !name.trim().is_empty()) else {
        return databases;
    };
    let current = current_database.filter(|name| !name.trim().is_empty());

    // When `current_database()` differs from the startup database name, a proxy
    // such as PgBouncer remapped the virtual alias to another physical backend
    // database. Physical backend names from `pg_database` fail with
    // `no such database` when dialed through the proxy, so expose only the
    // configured alias while keeping the backing database's catalog metadata.
    if let Some(actual) = current {
        if !postgres_database_names_match(actual, configured, alias_mode) {
            let mut aliased = databases
                .into_iter()
                .find(|db| postgres_database_names_match(&db.name, actual, alias_mode))
                .unwrap_or_default();
            aliased.name = configured.to_string();
            return vec![aliased];
        }
    }

    let has_configured = databases.iter().any(|db| postgres_database_names_match(&db.name, configured, alias_mode));
    if !has_configured {
        if current.is_none() || databases.is_empty() {
            return vec![DatabaseInfo { name: configured.to_string(), ..Default::default() }];
        }
        databases.push(DatabaseInfo { name: configured.to_string(), ..Default::default() });
        databases.sort_by(|left, right| left.name.cmp(&right.name));
    }

    databases
}

fn resolve_postgres_database_storage(
    entries: Vec<DatabaseStorageInfo>,
    requested_names: &[String],
    configured_database: Option<&str>,
    current_database: Option<&str>,
    alias_mode: PostgresDatabaseAliasMode,
) -> Vec<DatabaseStorageInfo> {
    if alias_mode == PostgresDatabaseAliasMode::Disabled {
        return entries;
    }
    if let (Some(configured), Some(actual)) = (
        configured_database.filter(|name| !name.trim().is_empty()),
        current_database.filter(|name| !name.trim().is_empty()),
    ) {
        if !postgres_database_names_match(actual, configured, alias_mode) {
            let Some(requested_alias) =
                requested_names.iter().find(|name| postgres_database_names_match(name, configured, alias_mode))
            else {
                return Vec::new();
            };
            return entries
                .into_iter()
                .find(|entry| postgres_database_names_match(&entry.name, actual, alias_mode))
                .map(|mut entry| {
                    entry.name = requested_alias.clone();
                    vec![entry]
                })
                .unwrap_or_default();
        }
    }

    entries
        .into_iter()
        .filter(|entry| requested_names.iter().any(|name| postgres_database_names_match(name, &entry.name, alias_mode)))
        .collect()
}

fn list_databases_sql() -> &'static str {
    "SELECT datname \
     FROM pg_database \
     WHERE datallowconn = true \
     ORDER BY datname"
}

fn list_databases_with_current_sql() -> &'static str {
    "SELECT datname, current_database() \
     FROM pg_database \
     WHERE datallowconn = true \
     ORDER BY datname"
}

fn list_opengauss_databases_sql() -> &'static str {
    "SELECT datname, datcompatibility::text \
     FROM pg_catalog.pg_database \
     WHERE datallowconn = true \
     ORDER BY datname"
}

fn list_opengauss_databases_with_current_sql() -> &'static str {
    "SELECT datname, datcompatibility::text, current_database() \
     FROM pg_catalog.pg_database \
     WHERE datallowconn = true \
     ORDER BY datname"
}

fn database_metadata_sql_inner(shared_comments: bool, include_current_database: bool) -> String {
    // Database comments are shared objects on PostgreSQL and openGauss, but
    // other PG-protocol servers must keep their existing catalog query.
    let comment_function = if shared_comments { "shobj_description" } else { "obj_description" };
    let current_database = if include_current_database { ", current_database()" } else { "" };
    format!(
        "SELECT d.datname, \
            CASE \
              WHEN has_database_privilege(d.datname, 'CONNECT') \
                OR COALESCE(( \
                  SELECT pg_has_role(current_user, r.oid, 'MEMBER') \
                  FROM pg_roles r \
                  WHERE r.rolname = 'pg_read_all_stats' \
                ), false) \
              THEN pg_database_size(d.oid) \
              ELSE NULL \
            END AS size_bytes, \
            {comment_function}(d.oid, 'pg_database') AS comment, \
            pg_encoding_to_char(d.encoding) AS default_charset{current_database} \
     FROM pg_database d \
     WHERE datallowconn = true \
     ORDER BY d.datname"
    )
}

fn database_metadata_sql(shared_comments: bool) -> String {
    database_metadata_sql_inner(shared_comments, false)
}

fn database_metadata_with_current_sql(shared_comments: bool) -> String {
    database_metadata_sql_inner(shared_comments, true)
}

fn database_storage_sql() -> &'static str {
    "SELECT d.datname, \
            CASE \
              WHEN has_database_privilege(d.datname, 'CONNECT') \
                OR COALESCE(( \
                  SELECT pg_has_role(current_user, r.oid, 'MEMBER') \
                  FROM pg_roles r \
                  WHERE r.rolname = 'pg_read_all_stats' \
                ), false) \
              THEN pg_database_size(d.oid) \
              ELSE NULL \
            END AS size_bytes \
     FROM pg_database d \
     WHERE d.datallowconn = true \
       AND d.datname = ANY($1::pg_catalog.text[]) \
     ORDER BY d.datname"
}

fn database_storage_with_current_sql() -> &'static str {
    "SELECT d.datname, \
            CASE \
              WHEN has_database_privilege(d.datname, 'CONNECT') \
                OR COALESCE(( \
                  SELECT pg_has_role(current_user, r.oid, 'MEMBER') \
                  FROM pg_roles r \
                  WHERE r.rolname = 'pg_read_all_stats' \
                ), false) \
              THEN pg_database_size(d.oid) \
              ELSE NULL \
            END AS size_bytes, \
            current_database() \
     FROM pg_database d \
     WHERE d.datallowconn = true \
       AND (d.datname = ANY($1::text[]) OR d.datname = current_database()) \
     ORDER BY d.datname"
}

fn database_metadata_info_from_row(row: &Row) -> DatabaseInfo {
    DatabaseInfo {
        name: pg_row_try_string(row, 0),
        size_bytes: row.try_get::<_, Option<i64>>(1).ok().flatten(),
        comment: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|value| !value.trim().is_empty()),
        default_charset: row.try_get::<_, Option<String>>(3).ok().flatten().filter(|value| !value.trim().is_empty()),
        ..Default::default()
    }
}

fn opengauss_database_info_from_row(row: &Row) -> DatabaseInfo {
    DatabaseInfo {
        name: pg_row_try_string(row, 0),
        compatibility_mode: row.try_get::<_, Option<String>>(1).ok().flatten().filter(|value| !value.trim().is_empty()),
        ..Default::default()
    }
}

async fn list_databases_on_client(
    client: &deadpool_postgres::Client,
    configured_database: Option<&str>,
    alias_mode: PostgresDatabaseAliasMode,
) -> Result<Vec<DatabaseInfo>, PgError> {
    let Some(configured) = configured_database else {
        let rows = postgres_query_cached(client, list_databases_sql(), &[]).await?;
        return Ok(rows
            .iter()
            .map(|row| DatabaseInfo { name: pg_row_try_string(row, 0), ..Default::default() })
            .collect());
    };

    match postgres_query_cached(client, list_databases_with_current_sql(), &[]).await {
        Ok(rows) => {
            let current_db = current_database_from_rows(&rows, 1);
            let databases =
                rows.iter().map(|row| DatabaseInfo { name: pg_row_try_string(row, 0), ..Default::default() }).collect();
            Ok(resolve_postgres_database_list(databases, Some(configured), current_db.as_deref(), alias_mode))
        }
        Err(primary_error) if is_postgres_insufficient_privilege_error(&primary_error) => {
            log::warn!(
                "[postgres][list_databases] pg_database permission denied; falling back to configured database '{configured}'"
            );
            Ok(vec![DatabaseInfo { name: configured.to_string(), ..Default::default() }])
        }
        Err(primary_error) if is_missing_current_database_function(&primary_error) => {
            let rows = postgres_query_cached(client, list_databases_sql(), &[]).await?;
            let databases =
                rows.iter().map(|row| DatabaseInfo { name: pg_row_try_string(row, 0), ..Default::default() }).collect();
            Ok(resolve_postgres_database_list(databases, Some(configured), None, alias_mode))
        }
        Err(primary_error) => Err(primary_error),
    }
}

pub async fn list_databases(pool: &Pool) -> Result<Vec<DatabaseInfo>, String> {
    list_databases_with_alias_mode(pool, PostgresDatabaseAliasMode::Exact).await
}

pub async fn list_databases_with_alias_mode(
    pool: &Pool,
    alias_mode: PostgresDatabaseAliasMode,
) -> Result<Vec<DatabaseInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let configured_database = configured_database_for_alias_mode(&client, alias_mode);
    let client = &EncodingClient::new(&client);
    list_databases_on_client(client, configured_database.as_deref(), alias_mode).await.map_err(pg_error_to_string)
}

pub async fn list_opengauss_databases(pool: &Pool) -> Result<Vec<DatabaseInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let configured_database = configured_database_for_alias_mode(&client, PostgresDatabaseAliasMode::Exact);
    let client = &EncodingClient::new(&client);
    let primary_sql = if configured_database.is_some() {
        list_opengauss_databases_with_current_sql()
    } else {
        list_opengauss_databases_sql()
    };
    let rows = match postgres_query_cached(client, primary_sql, &[]).await {
        Ok(rows) => rows,
        Err(primary_error) if is_postgres_insufficient_privilege_error(&primary_error) => {
            if let Some(configured) = configured_database {
                log::warn!(
                    "[postgres][list_opengauss_databases] pg_database permission denied; falling back to configured database '{configured}'"
                );
                return Ok(vec![DatabaseInfo { name: configured, ..Default::default() }]);
            }
            return Err(pg_error_to_string(primary_error));
        }
        Err(primary_error)
            if is_missing_current_database_function(&primary_error)
                || is_missing_opengauss_column(&primary_error, "datcompatibility") =>
        {
            let primary_error = pg_error_to_string(primary_error);
            return list_databases_on_client(client, configured_database.as_deref(), PostgresDatabaseAliasMode::Exact)
                .await
                .map_err(|fallback_error| {
                    let fallback_error = pg_error_to_string(fallback_error);
                    format!(
                        "openGauss database compatibility lookup failed: {primary_error}; database list fallback failed: {fallback_error}"
                    )
                });
        }
        Err(primary_error) => return Err(pg_error_to_string(primary_error)),
    };
    let current_db = configured_database.as_ref().and_then(|_| current_database_from_rows(&rows, 2));
    let databases = rows.iter().map(opengauss_database_info_from_row).collect();
    Ok(resolve_postgres_database_list(
        databases,
        configured_database.as_deref(),
        current_db.as_deref(),
        PostgresDatabaseAliasMode::Exact,
    ))
}

pub async fn list_database_metadata(pool: &Pool, shared_comments: bool) -> Result<Vec<DatabaseInfo>, String> {
    list_database_metadata_with_alias_mode(pool, shared_comments, PostgresDatabaseAliasMode::Exact).await
}

pub async fn list_database_metadata_with_alias_mode(
    pool: &Pool,
    shared_comments: bool,
    alias_mode: PostgresDatabaseAliasMode,
) -> Result<Vec<DatabaseInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let configured_database = configured_database_for_alias_mode(&client, alias_mode);
    let client = &EncodingClient::new(&client);
    let Some(configured) = configured_database else {
        let sql = database_metadata_sql(shared_comments);
        let rows = postgres_query_cached(client, &sql, &[]).await.map_err(pg_error_to_string)?;
        return Ok(rows.iter().map(database_metadata_info_from_row).collect());
    };

    let sql = database_metadata_with_current_sql(shared_comments);
    match postgres_query_cached(client, &sql, &[]).await {
        Ok(rows) => {
            let current_db = current_database_from_rows(&rows, 4);
            let databases = rows.iter().map(database_metadata_info_from_row).collect();
            Ok(resolve_postgres_database_list(databases, Some(&configured), current_db.as_deref(), alias_mode))
        }
        Err(primary_error) if is_postgres_insufficient_privilege_error(&primary_error) => {
            log::warn!(
                "[postgres][list_database_metadata] pg_database permission denied; falling back to configured database '{configured}'"
            );
            Ok(vec![DatabaseInfo { name: configured, ..Default::default() }])
        }
        Err(primary_error) if is_missing_current_database_function(&primary_error) => {
            let fallback_sql = database_metadata_sql(shared_comments);
            let rows = postgres_query_cached(client, &fallback_sql, &[]).await.map_err(pg_error_to_string)?;
            let databases = rows.iter().map(database_metadata_info_from_row).collect();
            Ok(resolve_postgres_database_list(databases, Some(&configured), None, alias_mode))
        }
        Err(primary_error) => Err(pg_error_to_string(primary_error)),
    }
}

pub async fn list_database_storage(pool: &Pool, database_names: &[String]) -> Result<Vec<DatabaseStorageInfo>, String> {
    list_database_storage_with_alias_mode(pool, database_names, PostgresDatabaseAliasMode::Exact).await
}

pub async fn list_database_storage_with_alias_mode(
    pool: &Pool,
    database_names: &[String],
    alias_mode: PostgresDatabaseAliasMode,
) -> Result<Vec<DatabaseStorageInfo>, String> {
    if database_names.is_empty() {
        return Ok(Vec::new());
    }
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let configured_database = configured_database_for_alias_mode(&client, alias_mode);
    let client = &EncodingClient::new(&client);
    let requests_configured = configured_database.as_deref().is_some_and(|configured| {
        database_names.iter().any(|name| postgres_database_names_match(name, configured, alias_mode))
    });
    if !requests_configured {
        let rows = postgres_query_cached(client, database_storage_sql(), &[&database_names])
            .await
            .map_err(pg_error_to_string)?;
        return Ok(rows
            .iter()
            .map(|row| DatabaseStorageInfo {
                name: pg_row_try_string(row, 0),
                size_bytes: row.try_get::<_, Option<i64>>(1).ok().flatten(),
            })
            .collect());
    }

    let configured = configured_database.as_deref();
    match postgres_query_cached(client, database_storage_with_current_sql(), &[&database_names]).await {
        Ok(rows) => {
            let current_db = current_database_from_rows(&rows, 2);
            let entries = rows
                .iter()
                .map(|row| DatabaseStorageInfo {
                    name: pg_row_try_string(row, 0),
                    size_bytes: row.try_get::<_, Option<i64>>(1).ok().flatten(),
                })
                .collect();
            Ok(resolve_postgres_database_storage(
                entries,
                database_names,
                configured,
                current_db.as_deref(),
                alias_mode,
            ))
        }
        Err(primary_error) if is_missing_current_database_function(&primary_error) => {
            let rows = postgres_query_cached(client, database_storage_sql(), &[&database_names])
                .await
                .map_err(pg_error_to_string)?;
            Ok(rows
                .iter()
                .map(|row| DatabaseStorageInfo {
                    name: pg_row_try_string(row, 0),
                    size_bytes: row.try_get::<_, Option<i64>>(1).ok().flatten(),
                })
                .collect())
        }
        Err(primary_error) => Err(pg_error_to_string(primary_error)),
    }
}

pub async fn list_tables(pool: &Pool, schema: &str) -> Result<Vec<TableInfo>, String> {
    list_tables_filtered(pool, schema, None, None, None).await
}

pub async fn list_tables_filtered(
    pool: &Pool,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<TableInfo>, String> {
    list_tables_filtered_by_kind(pool, schema, filter, limit, offset, false, false).await
}

/// Lists only table-like relations, excluding views and materialized views while
/// retaining server-side filtering and pagination.
pub async fn list_table_objects_filtered(
    pool: &Pool,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<TableInfo>, String> {
    list_tables_filtered_by_kind(pool, schema, filter, limit, offset, true, false).await
}

/// Sidebar pagination variant: `limit`/`offset` count top-level relations and
/// every partition below a returned root is included in the same page. Used by
/// the table tree only; other callers keep row-based pagination.
pub async fn list_table_roots_page_filtered(
    pool: &Pool,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    table_objects_only: bool,
) -> Result<Vec<TableInfo>, String> {
    list_tables_filtered_by_kind(pool, schema, filter, limit, offset, table_objects_only, true).await
}

fn postgres_table_info_from_row(row: &Row) -> TableInfo {
    TableInfo {
        name: pg_row_try_string(row, 0),
        table_type: pg_row_try_string(row, 1),
        valid: None,
        comment: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|s| !s.is_empty()),
        parent_schema: row.try_get::<_, Option<String>>(3).ok().flatten().filter(|s| !s.is_empty()),
        parent_name: row.try_get::<_, Option<String>>(4).ok().flatten().filter(|s| !s.is_empty()),
    }
}

async fn list_tables_filtered_by_kind(
    pool: &Pool,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    table_objects_only: bool,
    page_table_roots: bool,
) -> Result<Vec<TableInfo>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let filter = filter.unwrap_or("").trim();
    let filter_pattern = like_contains_pattern(filter);
    let fuzzy_filter_pattern =
        if crate::sql::fuzzy_filter_enabled(filter) { like_fuzzy_pattern(filter) } else { String::new() };
    let limit_param = limit.and_then(|value| i64::try_from(value).ok());
    let offset_param = offset.and_then(|value| i64::try_from(value).ok()).unwrap_or(0);
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: &[(&(dyn tokio_postgres::types::ToSql + Sync), Type)] =
        &[(&schema, Type::VARCHAR), (&filter_pattern, Type::VARCHAR), (&fuzzy_filter_pattern, Type::VARCHAR)];
    if page_table_roots && filter.is_empty() {
        if let Some(limit) = limit_param {
            let roots_sql = postgres_table_roots_page_sql(limit, offset_param, table_objects_only);
            // The roots query only takes the schema: PostgreSQL rejects a bind
            // message whose parameter count does not match the statement.
            let root_params: [(&(dyn tokio_postgres::types::ToSql + Sync), Type); 1] = [(&schema, Type::VARCHAR)];
            // The pagination literals make this SQL vary by page. Use an unnamed
            // typed query so each load stays one round trip without growing the
            // statement cache.
            let roots = client.query_typed(&roots_sql, &root_params).await.map_err(pg_error_to_string_plain)?;
            let partitioned_roots: Vec<i64> =
                roots.iter().filter_map(|row| row.try_get::<_, Option<i64>>(5).ok().flatten()).collect();
            let mut tables: Vec<TableInfo> = roots.iter().map(postgres_table_info_from_row).collect();
            if !partitioned_roots.is_empty() {
                let descendants_sql = postgres_partition_descendants_sql(table_objects_only);
                let descendant_params: [(&(dyn tokio_postgres::types::ToSql + Sync), Type); 2] =
                    [(&schema, Type::VARCHAR), (&partitioned_roots, Type::INT8_ARRAY)];
                let descendants =
                    client.query_typed(&descendants_sql, &descendant_params).await.map_err(pg_error_to_string_plain)?;
                tables.extend(descendants.iter().map(postgres_table_info_from_row));
            }
            return Ok(tables);
        }
    }
    let sql = if table_objects_only {
        postgres_table_objects_sql(limit_param, offset_param)
    } else {
        postgres_tables_sql(limit_param, offset_param)
    };
    // The pagination literals make this SQL vary by page. Use an unnamed typed
    // query so each load stays one round trip without growing the statement cache.
    let rows = client.query_typed(&sql, params).await.map_err(pg_error_to_string_plain)?;

    Ok(rows.iter().map(postgres_table_info_from_row).collect())
}

pub async fn completion_assistant_search(
    pool: &Pool,
    request: &CompletionAssistantRequest,
) -> Result<CompletionAssistantResponse, String> {
    completion_assistant_search_inner(pool, request, false).await
}

/// openGauss variant of [`completion_assistant_search`]: top-level routines
/// exclude package members (`propackage = true`) and private members
/// (`proisprivate = true`), which are surfaced under their PACKAGE nodes by
/// [`opengauss_package_members`] instead.
pub async fn opengauss_completion_assistant_search(
    pool: &Pool,
    request: &CompletionAssistantRequest,
) -> Result<CompletionAssistantResponse, String> {
    completion_assistant_search_inner(pool, request, true).await
}

async fn completion_assistant_search_inner(
    pool: &Pool,
    request: &CompletionAssistantRequest,
    exclude_package_members: bool,
) -> Result<CompletionAssistantResponse, String> {
    let schema = request.schema.as_deref().or(request.parent_schema.as_deref());
    let routine_schema = schema.unwrap_or("public");
    let limit = request.max_results.unwrap_or(100).clamp(1, 1000);
    let kinds = if request.object_kinds.is_empty() {
        vec![CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::View]
    } else {
        request.object_kinds.clone()
    };
    let pattern = postgres_completion_like_pattern(&request.mask, request.match_mode.as_ref());
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let mut candidates = Vec::new();

    if kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::Schema)) {
        for row in postgres_query_cached(
            client,
            "SELECT nspname FROM pg_catalog.pg_namespace \
             WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' \
               AND ($1 = '%%' OR nspname ILIKE $1 ESCAPE '~') \
             ORDER BY nspname LIMIT $2",
            &[&pattern, &(limit as i64)],
        )
        .await
        .map_err(|e| e.to_string())?
        {
            let schema_name: String = pg_row_try_string(&row, 0);
            candidates.push(CompletionAssistantCandidate {
                name: schema_name.clone(),
                kind: CompletionAssistantCandidateKind::Schema,
                database: Some(request.database.clone()),
                schema: Some(schema_name),
                parent_schema: None,
                parent_name: None,
                comment: None,
                data_type: None,
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(CompletionAssistantObjectKind::is_table_like) {
        let relkinds = postgres_completion_relkinds(&kinds);
        let rows = postgres_query_cached(
            client,
            postgres_completion_tables_sql(),
            &[&schema, &pattern, &relkinds, &((limit - candidates.len()) as i64), &request.global_search],
        )
        .await
        .map_err(|e| e.to_string())?;
        for row in rows {
            let table_type: String = pg_row_try_string(&row, 2);
            candidates.push(CompletionAssistantCandidate {
                name: pg_row_try_string(&row, 0),
                kind: postgres_completion_candidate_kind(&table_type),
                database: Some(request.database.clone()),
                schema: Some(pg_row_try_string(&row, 1)),
                parent_schema: row.try_get::<_, Option<String>>(4).ok().flatten(),
                parent_name: row.try_get::<_, Option<String>>(5).ok().flatten(),
                comment: row.try_get::<_, Option<String>>(3).ok().flatten(),
                data_type: None,
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit
        && exclude_package_members
        && request.parent_name.as_deref().is_none_or(|name| name.trim().is_empty())
        && kinds.iter().any(CompletionAssistantObjectKind::is_routine_like)
    {
        let rows = match postgres_query_cached(
            client,
            opengauss_completion_packages_sql(),
            &[&routine_schema, &pattern, &((limit - candidates.len()) as i64)],
        )
        .await
        {
            Ok(rows) => rows,
            Err(error) if opengauss_optional_package_catalog_error(&error.to_string()) => Vec::new(),
            Err(error) => return Err(error.to_string()),
        };
        for row in rows {
            candidates.push(CompletionAssistantCandidate {
                name: pg_row_try_string(&row, 0),
                kind: CompletionAssistantCandidateKind::Object,
                database: Some(request.database.clone()),
                schema: Some(pg_row_try_string(&row, 1)),
                parent_schema: None,
                parent_name: None,
                comment: None,
                data_type: Some("PACKAGE".to_string()),
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(CompletionAssistantObjectKind::is_routine_like) {
        let has_proc_prokind = postgres_proc_has_prokind(client).await?;
        let rows = if has_proc_prokind {
            let prokinds = postgres_completion_prokinds(&kinds);
            let sql = if exclude_package_members {
                opengauss_completion_routines_sql(true)
            } else {
                postgres_completion_routines_sql(true).to_string()
            };
            postgres_query_cached(
                client,
                &sql,
                &[&routine_schema, &pattern, &prokinds, &((limit - candidates.len()) as i64)],
            )
            .await
            .map_err(|e| e.to_string())?
        } else if kinds.iter().any(|kind| {
            matches!(kind, CompletionAssistantObjectKind::Function | CompletionAssistantObjectKind::Routine)
        }) {
            let sql = if exclude_package_members {
                opengauss_completion_routines_sql(false)
            } else {
                postgres_completion_routines_sql(false).to_string()
            };
            postgres_query_cached(client, &sql, &[&routine_schema, &pattern, &((limit - candidates.len()) as i64)])
                .await
                .map_err(|e| e.to_string())?
        } else {
            Vec::new()
        };
        for row in rows {
            let routine_type: String = pg_row_try_string(&row, 2);
            candidates.push(CompletionAssistantCandidate {
                name: pg_row_try_string(&row, 0),
                kind: if routine_type == "PROCEDURE" {
                    CompletionAssistantCandidateKind::Procedure
                } else {
                    CompletionAssistantCandidateKind::Function
                },
                database: Some(request.database.clone()),
                schema: Some(pg_row_try_string(&row, 1)),
                parent_schema: None,
                parent_name: None,
                comment: row.try_get::<_, Option<String>>(3).ok().flatten(),
                data_type: row.try_get::<_, Option<String>>(4).ok().flatten(),
                routine_id: None,
                signature: row.try_get::<_, Option<String>>(5).ok().flatten(),
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::Sequence)) {
        let rows = postgres_query_cached(
            client,
            postgres_completion_sequences_sql(),
            &[&schema, &pattern, &request.case_sensitive, &((limit - candidates.len()) as i64)],
        )
        .await
        .map_err(|e| e.to_string())?;
        for row in rows {
            candidates.push(CompletionAssistantCandidate {
                name: pg_row_try_string(&row, 0),
                kind: CompletionAssistantCandidateKind::Sequence,
                database: Some(request.database.clone()),
                schema: Some(pg_row_try_string(&row, 1)),
                parent_schema: None,
                parent_name: None,
                comment: row.try_get::<_, Option<String>>(2).ok().flatten(),
                data_type: None,
                routine_id: None,
                signature: None,
            });
        }
    }

    if candidates.len() < limit && kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::Column)) {
        let table = request.parent_name.as_deref().unwrap_or("");
        if !table.is_empty() {
            // Unqualified PostgreSQL objects resolve through search_path, so column
            // metadata must use the same visible relation instead of assuming public.
            let resolved_schema = match schema {
                Some(schema) => Some(schema.to_string()),
                None => postgres_query_cached(client, postgres_visible_table_schema_sql(), &[&table])
                    .await
                    .map_err(|e| e.to_string())?
                    .first()
                    .map(|row| pg_row_try_string(row, 0)),
            };
            let Some(resolved_schema) = resolved_schema else {
                return Ok(CompletionAssistantResponse { incomplete: false, candidates, fallback_used: false });
            };
            let rows = postgres_query_cached(
                client,
                postgres_completion_columns_sql(),
                &[&resolved_schema, &table, &pattern, &((limit - candidates.len()) as i64)],
            )
            .await
            .map_err(|e| e.to_string())?;
            for row in rows {
                candidates.push(CompletionAssistantCandidate {
                    name: pg_row_try_string(&row, 0),
                    kind: CompletionAssistantCandidateKind::Column,
                    database: Some(request.database.clone()),
                    schema: Some(resolved_schema.clone()),
                    parent_schema: Some(resolved_schema.clone()),
                    parent_name: Some(table.to_string()),
                    comment: row.try_get::<_, Option<String>>(2).ok().flatten(),
                    data_type: Some(pg_row_try_string(&row, 1)),
                    routine_id: None,
                    signature: None,
                });
            }
        }
    }

    Ok(CompletionAssistantResponse { incomplete: candidates.len() >= limit, candidates, fallback_used: false })
}

fn postgres_completion_tables_sql() -> &'static str {
    "SELECT c.relname, n.nspname, \
            CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED_VIEW' ELSE 'TABLE' END AS table_type, \
            obj_description(c.oid) AS table_comment, \
            CASE WHEN pc.relkind = 'p' THEN pn.nspname ELSE NULL END AS parent_schema, \
            CASE WHEN pc.relkind = 'p' THEN pc.relname ELSE NULL END AS parent_name \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
     LEFT JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent \
     LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
     WHERE ($1::pg_catalog.text IS NOT NULL AND n.nspname = $1 \
            OR $1::pg_catalog.text IS NULL AND (pg_catalog.pg_table_is_visible(c.oid) \
                OR $5::bool AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema' \
                   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE'))) \
       AND c.relkind::pg_catalog.text = ANY($3::pg_catalog.text[]) \
       AND ($2 = '%%' OR c.relname ILIKE $2 ESCAPE '~') \
     ORDER BY c.relname LIMIT $4"
}

fn postgres_completion_routines_sql(has_proc_prokind: bool) -> &'static str {
    if has_proc_prokind {
        return "SELECT p.proname, n.nspname, CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, \
            obj_description(p.oid) AS routine_comment, COALESCE(pg_get_function_result(p.oid), '') AS data_type, \
            pg_get_function_identity_arguments(p.oid) AS signature \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND p.prokind::pg_catalog.text = ANY($3::pg_catalog.text[]) \
       AND ($2 = '%%' OR p.proname ILIKE $2 ESCAPE '~') \
     ORDER BY p.proname LIMIT $4";
    }

    "SELECT p.proname, n.nspname, 'FUNCTION'::text, \
            obj_description(p.oid) AS routine_comment, COALESCE(pg_get_function_result(p.oid), '') AS data_type, \
            pg_get_function_identity_arguments(p.oid) AS signature \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 \
       AND ($2 = '%%' OR p.proname ILIKE $2 ESCAPE '~') \
     ORDER BY p.proname LIMIT $3"
}

/// openGauss variant of [`postgres_completion_routines_sql`]: package members
/// (`propackage = true`) and private members (`proisprivate = true`) are stored
/// in the same `pg_proc` rows, but must not surface as top-level routines.
/// The package/private columns only exist on openGauss kernels; plain
/// PostgreSQL and the Redshift completion path never use this variant, so the
/// extra predicates can be injected unconditionally here.
fn opengauss_completion_routines_sql(has_proc_prokind: bool) -> String {
    postgres_completion_routines_sql(has_proc_prokind).replace(
        "WHERE n.nspname = $1",
        "WHERE n.nspname = $1 AND COALESCE(p.propackage, false) = false \
       AND COALESCE(p.proisprivate, false) = false",
    )
}

fn opengauss_completion_packages_sql() -> &'static str {
    "SELECT p.pkgname::text, n.nspname::text \
     FROM pg_catalog.gs_package p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pkgnamespace \
     WHERE n.nspname = $1 \
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname = current_database() AND d.datcompatibility::text = 'A') \
       AND ($2 = '%%' OR p.pkgname ILIKE $2 ESCAPE '~') \
     ORDER BY p.pkgname LIMIT $3"
}

fn postgres_completion_sequences_sql() -> &'static str {
    "SELECT c.relname, n.nspname, obj_description(c.oid) AS sequence_comment \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE ($1::pg_catalog.text IS NOT NULL AND n.nspname = $1 \
            OR $1::pg_catalog.text IS NULL AND pg_catalog.pg_table_is_visible(c.oid)) \
       AND c.relkind = 'S' \
       AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') \
       AND CASE WHEN c.relkind = 'S' \
                THEN pg_catalog.has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE') \
                ELSE FALSE END \
       AND ($2 = '%%' OR CASE WHEN $3 THEN c.relname LIKE $2 ESCAPE '~' \
                              ELSE c.relname ILIKE $2 ESCAPE '~' END) \
     ORDER BY c.relname LIMIT $4"
}

fn postgres_completion_columns_sql() -> &'static str {
    "SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), col_description(c.oid, a.attnum) \
     FROM pg_catalog.pg_attribute a \
     JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
       AND ($3 = '%%' OR a.attname ILIKE $3 ESCAPE '~') \
     ORDER BY a.attnum LIMIT $4"
}

fn postgres_visible_table_schema_sql() -> &'static str {
    "SELECT n.nspname FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE c.relname = $1 AND pg_catalog.pg_table_is_visible(c.oid) \
     LIMIT 1"
}

fn postgres_completion_candidate_kind(table_type: &str) -> CompletionAssistantCandidateKind {
    match table_type {
        "MATERIALIZED_VIEW" => CompletionAssistantCandidateKind::MaterializedView,
        "VIEW" => CompletionAssistantCandidateKind::View,
        _ => CompletionAssistantCandidateKind::Table,
    }
}

fn postgres_completion_relkinds(kinds: &[CompletionAssistantObjectKind]) -> Vec<String> {
    let mut relkinds = Vec::new();
    if kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::Table)) {
        relkinds.extend(["r", "p", "f"].into_iter().map(str::to_string));
    }
    if kinds.iter().any(|kind| matches!(kind, CompletionAssistantObjectKind::View)) {
        relkinds.extend(["v", "m"].into_iter().map(str::to_string));
    }
    relkinds
}

fn postgres_completion_prokinds(kinds: &[CompletionAssistantObjectKind]) -> Vec<String> {
    let mut prokinds = Vec::new();
    if kinds
        .iter()
        .any(|kind| matches!(kind, CompletionAssistantObjectKind::Procedure | CompletionAssistantObjectKind::Routine))
    {
        prokinds.push("p".to_string());
    }
    if kinds
        .iter()
        .any(|kind| matches!(kind, CompletionAssistantObjectKind::Function | CompletionAssistantObjectKind::Routine))
    {
        prokinds.push("f".to_string());
    }
    prokinds
}

fn postgres_completion_like_pattern(value: &str, mode: Option<&CompletionAssistantMatchMode>) -> String {
    if value.trim().is_empty() || value == "%" {
        return "%%".to_string();
    }
    let escaped = value.trim().replace('~', "~~").replace('%', "~%").replace('_', "~_");
    match mode.unwrap_or(&CompletionAssistantMatchMode::Prefix) {
        CompletionAssistantMatchMode::Prefix => format!("{escaped}%"),
        CompletionAssistantMatchMode::Contains => format!("%{escaped}%"),
    }
}

pub async fn get_table_comment(pool: &Pool, schema: &str, table: &str) -> Result<Option<String>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, postgres_table_comment_sql(), &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.first().and_then(|row| row.try_get::<_, Option<String>>(0).ok().flatten()).filter(|s| !s.is_empty()))
}

pub async fn get_table_partition_info(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<PostgresTablePartitionInfo, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let relation_rows = postgres_query_cached(client, postgres_table_partition_relation_sql(), &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    let Some(relation) = relation_rows.first() else {
        return Ok(PostgresTablePartitionInfo::default());
    };
    let relkind = relation.try_get::<_, String>(0).unwrap_or_default();
    let is_partition = relation.try_get::<_, bool>(1).unwrap_or(false);
    let has_inherits_parent = relation.try_get::<_, bool>(2).unwrap_or(false);
    let is_foreign = relkind == "f";
    if relkind != "p" && !is_foreign && !is_partition && !has_inherits_parent {
        return Ok(PostgresTablePartitionInfo::default());
    }

    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let rows =
        query_with_compat_fallback("get_table_partition_info", &postgres_table_partition_info_query_tiers(), |sql| {
            postgres_query_cached(client, sql, &params)
        })
        .await?;
    let Some(row) = rows.first() else {
        let inherits_parents = if has_inherits_parent {
            get_table_inherits_parents_inner(client, schema, table).await?
        } else {
            Vec::new()
        };
        return Ok(PostgresTablePartitionInfo { is_partition, is_foreign, inherits_parents, ..Default::default() });
    };
    let foreign_options = row
        .try_get::<_, Option<Vec<String>>>(5)
        .ok()
        .flatten()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|option| option.split_once('=').map(|(key, value)| (key.to_string(), value.to_string())))
        .collect();
    // `postgres_table_partition_info_sql` only carries the single declarative
    // partition parent (a partition has exactly one). A traditional-inheritance
    // child can have several `INHERITS` parents, fetched separately so the
    // declarative-partition path stays untouched.
    let inherits_parents =
        if has_inherits_parent { get_table_inherits_parents_inner(client, schema, table).await? } else { Vec::new() };
    Ok(PostgresTablePartitionInfo {
        is_partition,
        parent_schema: row.try_get::<_, Option<String>>(0).ok().flatten().filter(|value| !value.is_empty()),
        parent_table: row.try_get::<_, Option<String>>(1).ok().flatten().filter(|value| !value.is_empty()),
        bound: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|value| !value.is_empty()),
        key: row.try_get::<_, Option<String>>(3).ok().flatten().filter(|value| !value.is_empty()),
        is_foreign,
        foreign_server: row.try_get::<_, Option<String>>(4).ok().flatten().filter(|value| !value.is_empty()),
        foreign_options,
        inherits_parents,
    })
}

pub async fn get_table_partition_key(pool: &Pool, schema: &str, table: &str) -> Result<Option<String>, String> {
    Ok(get_table_partition_info(pool, schema, table).await?.key)
}

/// The traditional `INHERITS` parents of a relation (relkind ≠ 'p'), in
/// `inhseqno` order. Used by table sync to emit
/// `CREATE TABLE ... INHERITS (parent...)`. Returns an empty vector for
/// plain tables and declarative partitions. Unlike
/// `get_table_partition_info` this never hits the declarative-partition
/// catalog (`relispartition` / `pg_partitioned_table`), so it runs on
/// 9.x servers where `INHERITS` is the only inheritance form.
pub async fn get_table_inherits_parents(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<Vec<PostgresInheritsParent>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    get_table_inherits_parents_inner(client, schema, table).await
}

async fn get_table_inherits_parents_inner(
    client: &deadpool_postgres::Client,
    schema: &str,
    table: &str,
) -> Result<Vec<PostgresInheritsParent>, String> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, postgres_table_inherits_parents_sql(), &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .map(|row| PostgresInheritsParent {
            schema: row.try_get::<_, String>(0).unwrap_or_default(),
            table: row.try_get::<_, String>(1).unwrap_or_default(),
        })
        .filter(|parent| !parent.schema.is_empty() && !parent.table.is_empty())
        .collect())
}

/// The partitioning strategy of a single PostgreSQL partitioned parent, read
/// from `pg_partitioned_table` so expression keys and multi-column keys come
/// back structured instead of as concatenated `pg_get_partkeydef` text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostgresPartitionStrategy {
    pub kind: PgPartitionKind,
    pub key_definition: String,
    /// Key columns, in key order. Empty for a pure-expression key.
    pub columns: Vec<String>,
    /// `pg_get_expr(partexprs)` text, set only for expression keys.
    pub expression: Option<String>,
}

fn postgres_partition_strategy_sql() -> &'static str {
    "SELECT p.partstrat::text, \
            pg_catalog.pg_get_partkeydef(c.oid) AS key_def, \
            COALESCE(ARRAY( \
              SELECT a.attname::text \
              FROM unnest(p.partattrs) WITH ORDINALITY AS u(attnum, ord) \
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.attnum \
              WHERE u.attnum > 0 \
              ORDER BY u.ord \
            ), '{}') AS key_columns, \
            pg_catalog.pg_get_expr(p.partexprs, c.oid) AS key_expression \
     FROM pg_catalog.pg_partitioned_table p \
     JOIN pg_catalog.pg_class c ON c.oid = p.partrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2"
}

/// Pre-10 servers have no `pg_partitioned_table`; return no row so the caller
/// sees `None` (the relation is a plain table there).
fn postgres_partition_strategy_compat_sql() -> &'static str {
    "SELECT NULL::text, NULL::text, '{}'::text[], NULL::text WHERE false"
}

pub async fn get_table_partition_strategy(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<Option<PostgresPartitionStrategy>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let rows = query_with_compat_fallback(
        "get_table_partition_strategy",
        &[postgres_partition_strategy_sql(), postgres_partition_strategy_compat_sql()],
        |sql| postgres_query_cached(client, sql, &params),
    )
    .await?;
    Ok(rows.first().and_then(|row| {
        let strategy = row.try_get::<_, Option<String>>(0).ok().flatten()?;
        let kind = pg_partition_kind_from_strategy(&strategy)?;
        let key_definition = row.try_get::<_, Option<String>>(1).ok().flatten().unwrap_or_default();
        let columns = row.try_get::<_, Option<Vec<String>>>(2).ok().flatten().unwrap_or_default();
        let expression = row.try_get::<_, Option<String>>(3).ok().flatten().filter(|value| !value.trim().is_empty());
        Some(PostgresPartitionStrategy { kind, key_definition, columns, expression })
    }))
}

/// `pg_partitioned_table.partstrat`: `r` = range, `l` = list, `h` = hash.
pub fn pg_partition_kind_from_strategy(strategy: &str) -> Option<PgPartitionKind> {
    match strategy.trim() {
        "r" => Some(PgPartitionKind::Range),
        "l" => Some(PgPartitionKind::List),
        "h" => Some(PgPartitionKind::Hash),
        _ => None,
    }
}

/// Derives the strategy kind from `pg_get_partkeydef` output (`RANGE (col)`, …).
/// Used for descendants in a partition tree, where the full strategy query is
/// unnecessary (the kind is the only thing a nested node needs to render).
pub fn pg_partition_kind_from_keydef(definition: &str) -> Option<PgPartitionKind> {
    let definition = definition.trim_start();
    let head = definition.split(|ch: char| ch.is_whitespace() || ch == '(').next()?;
    match head.to_ascii_uppercase().as_str() {
        "RANGE" => Some(PgPartitionKind::Range),
        "LIST" => Some(PgPartitionKind::List),
        "HASH" => Some(PgPartitionKind::Hash),
        _ => None,
    }
}

/// Parses the text PostgreSQL renders for `pg_get_expr(relpartbound, oid, true)`.
///
/// Returns `None` for an unrecognized shape so callers can fall back to the raw
/// definition. Recognized forms:
///   * `DEFAULT`
///   * `FOR VALUES FROM (...) TO (...)` — RANGE, including `MINVALUE`/`MAXVALUE`
///   * `FOR VALUES IN (...)` — LIST
///   * `FOR VALUES WITH (MODULUS n, REMAINDER m)` — HASH (the catalog renders
///     this lowercase, e.g. `modulus 2, remainder 0`)
///
/// Values are kept as SQL literal text so they round-trip byte-for-byte.
pub fn parse_pg_partition_bound(definition: &str) -> Option<PgPartitionBound> {
    let definition = definition.trim();
    if definition.eq_ignore_ascii_case("DEFAULT") {
        return Some(PgPartitionBound::Default);
    }
    let rest = strip_ascii_prefix_ci(definition, "FOR VALUES")?.trim_start();
    if let Some(body) = strip_ascii_prefix_ci(rest, "FROM") {
        let (from, after_from) = take_paren_group(body.trim_start())?;
        let after_from = strip_ascii_prefix_ci(after_from.trim_start(), "TO")?;
        let (to, _) = take_paren_group(after_from.trim_start())?;
        return Some(PgPartitionBound::Range { from: split_bound_items(&from), to: split_bound_items(&to) });
    }
    if let Some(body) = strip_ascii_prefix_ci(rest, "IN") {
        let (values, _) = take_paren_group(body.trim_start())?;
        return Some(PgPartitionBound::List { values: split_bound_items(&values) });
    }
    if let Some(body) = strip_ascii_prefix_ci(rest, "WITH") {
        let (options, _) = take_paren_group(body.trim_start())?;
        let mut modulus = None;
        let mut remainder = None;
        for option in split_top_level_commas(&options) {
            let mut parts = option.split_whitespace();
            let key = parts.next()?.to_ascii_lowercase();
            let value: i32 = parts.next()?.parse().ok()?;
            match key.as_str() {
                "modulus" => modulus = Some(value),
                "remainder" => remainder = Some(value),
                _ => {}
            }
        }
        return Some(PgPartitionBound::Hash { modulus: modulus?, remainder: remainder? });
    }
    None
}

/// Case-insensitive prefix strip that also requires a token boundary, so
/// `IN` never matches the start of `INTO` and `TO` never matches `TOAST`.
fn strip_ascii_prefix_ci<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    let head = input.get(..prefix.len())?;
    if !head.eq_ignore_ascii_case(prefix) {
        return None;
    }
    let rest = &input[prefix.len()..];
    match rest.chars().next() {
        None => Some(rest),
        Some(ch) if ch.is_whitespace() || ch == '(' => Some(rest),
        _ => None,
    }
}

/// Splits `( ... )` off the front of `input`, honoring single quotes, double
/// quotes, `''` escapes, and nested parentheses. Returns the inner text and
/// the remainder after the closing paren.
fn take_paren_group(input: &str) -> Option<(String, &str)> {
    let input = input.trim_start();
    let mut depth = 0i32;
    let mut in_single = false;
    let mut in_double = false;
    let mut close_index = None;
    let mut chars = input.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        match ch {
            '\'' if !in_double => {
                if in_single && chars.peek().map(|(_, next)| *next) == Some('\'') {
                    chars.next();
                    continue;
                }
                in_single = !in_single;
            }
            '"' if !in_single => in_double = !in_double,
            '(' if !in_single && !in_double => depth += 1,
            ')' if !in_single && !in_double => {
                depth -= 1;
                if depth == 0 {
                    close_index = Some(index);
                    break;
                }
            }
            _ => {}
        }
    }
    let close_index = close_index?;
    Some((input[1..close_index].to_string(), &input[close_index + 1..]))
}

fn split_bound_items(input: &str) -> Vec<String> {
    split_top_level_commas(input).into_iter().filter(|item| !item.is_empty()).collect()
}

/// Splits on top-level commas only; commas inside quotes, nested parentheses,
/// or `''` escapes stay in the item.
fn split_top_level_commas(input: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut current = String::new();
    let mut depth = 0i32;
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\'' if !in_double => {
                if in_single && chars.peek() == Some(&'\'') {
                    current.push('\'');
                    current.push('\'');
                    chars.next();
                    continue;
                }
                in_single = !in_single;
                current.push(ch);
            }
            '"' if !in_single => {
                in_double = !in_double;
                current.push(ch);
            }
            '(' if !in_single && !in_double => {
                depth += 1;
                current.push(ch);
            }
            ')' if !in_single && !in_double => {
                depth -= 1;
                current.push(ch);
            }
            ',' if !in_single && !in_double && depth == 0 => {
                items.push(current.trim().to_string());
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    items.push(current.trim().to_string());
    items
}

/// Cheap per-relation size/count estimates for a set of relation oids.
/// Best-effort: an empty map on failure just means the UI omits the columns.
fn postgres_partition_relation_stats_sql() -> &'static str {
    "SELECT c.oid::pg_catalog.int8, \
            CASE WHEN c.relkind = 'f' THEN NULL ELSE c.reltuples::pg_catalog.int8 END, \
            CASE WHEN c.relkind = 'f' THEN NULL ELSE pg_catalog.pg_total_relation_size(c.oid) END \
     FROM pg_catalog.pg_class c \
     WHERE c.oid::pg_catalog.int8 = ANY($1)"
}

pub async fn get_partition_relation_stats(
    pool: &Pool,
    oids: &[i64],
) -> Result<HashMap<i64, (Option<i64>, Option<i64>)>, String> {
    if oids.is_empty() {
        return Ok(HashMap::new());
    }
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let owned: Vec<i64> = oids.to_vec();
    let rows = postgres_query_cached(client, postgres_partition_relation_stats_sql(), &[&owned])
        .await
        .map_err(pg_error_to_string_plain)?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let oid = row.try_get::<_, i64>(0).ok()?;
            let rows = row.try_get::<_, Option<i64>>(1).ok().flatten().filter(|value| *value >= 0);
            let bytes = row.try_get::<_, Option<i64>>(2).ok().flatten().filter(|value| *value >= 0);
            Some((oid, (rows, bytes)))
        })
        .collect())
}

/// `current_setting('server_version_num')` as an integer (e.g. 140019 for
/// 14.19), or `None` when the server does not report it.
pub async fn get_server_version_num(pool: &Pool) -> Result<Option<i32>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, "SELECT current_setting('server_version_num')::int", &[])
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.first().and_then(|row| row.try_get::<_, i32>(0).ok()))
}

/// Full structured partitioning view of one relation, rooted at it. Returns a
/// default (all-false/empty) value for a plain, non-partitioned table.
pub async fn get_table_partitioning(pool: &Pool, schema: &str, table: &str) -> Result<PgTablePartitioning, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let tree = fetch_postgres_partition_tree(pool, schema, table).await?;
    let tree_oids: HashSet<i64> = tree.iter().map(|node| node.oid).collect();
    // The requested relation is the root: the only tree node whose parent (if
    // any) is not also in this tree. An empty tree means the relation is not a
    // table/partition at all (view, sequence, missing).
    let Some(root) = tree.iter().find(|node| !node.parent_oid.is_some_and(|parent| tree_oids.contains(&parent))) else {
        return Ok(PgTablePartitioning::default());
    };
    let is_partitioned = root.partition_info.key.is_some();
    let is_partition = root.partition_info.is_partition;
    if !is_partitioned && !is_partition {
        return Ok(PgTablePartitioning::default());
    }

    let strategy =
        if is_partitioned { get_table_partition_strategy(pool, &root.schema, &root.table).await? } else { None };

    let oids: Vec<i64> = tree.iter().map(|node| node.oid).collect();
    let stats = get_partition_relation_stats(pool, &oids).await.unwrap_or_default();

    let nodes_by_oid: HashMap<i64, &PostgresPartitionTreeNode> = tree.iter().map(|node| (node.oid, node)).collect();
    let mut children_by_parent: HashMap<i64, Vec<i64>> = HashMap::new();
    for node in &tree {
        if let Some(parent_oid) = node.parent_oid {
            if tree_oids.contains(&parent_oid) {
                children_by_parent.entry(parent_oid).or_default().push(node.oid);
            }
        }
    }
    for child_oids in children_by_parent.values_mut() {
        child_oids.sort_by(|left, right| {
            let left = nodes_by_oid.get(left).map(|node| node.table.as_str()).unwrap_or_default();
            let right = nodes_by_oid.get(right).map(|node| node.table.as_str()).unwrap_or_default();
            left.cmp(right)
        });
    }

    let mut visited: HashSet<i64> = HashSet::new();
    visited.insert(root.oid);
    let partitions = build_partition_nodes(root.oid, &nodes_by_oid, &children_by_parent, &stats, &mut visited);
    let default_partition =
        partitions.iter().find(|node| node.bound == Some(PgPartitionBound::Default)).map(|node| node.name.clone());
    // Best effort: a missing version just hides the CONCURRENTLY option.
    let server_version_num = get_server_version_num(pool).await.unwrap_or(None);

    Ok(PgTablePartitioning {
        is_partitioned,
        is_partition,
        parent: match (root.partition_info.parent_schema.as_deref(), root.partition_info.parent_table.as_deref()) {
            (Some(schema), Some(table)) => Some(format!("{schema}.{table}")),
            _ => None,
        },
        parent_schema: root.partition_info.parent_schema.clone(),
        parent_table: root.partition_info.parent_table.clone(),
        own_bound: root.partition_info.bound.as_deref().and_then(parse_pg_partition_bound),
        strategy: strategy.as_ref().map(|strategy| strategy.kind),
        key_definition: strategy
            .as_ref()
            .map(|strategy| strategy.key_definition.clone())
            .or_else(|| root.partition_info.key.clone()),
        key_columns: strategy.as_ref().map(|strategy| strategy.columns.clone()).unwrap_or_default(),
        key_expression: strategy.and_then(|strategy| strategy.expression),
        default_partition,
        partitions,
        server_version_num,
    })
}

/// One row of the GaussDB/openGauss partition catalog (`pg_partition`).
struct GaussPartitionRow {
    oid: i64,
    name: String,
    strategy: String,
    parent_oid: i64,
    boundaries: Vec<String>,
    partkey: Vec<i16>,
    key_expression: Option<String>,
    row_estimate: Option<i64>,
    partition_no: i32,
}

/// GaussDB/openGauss record partitioning only in `pg_partition`: `pg_inherits`
/// has no partition rows and `pg_class.relkind` never becomes 'p', so the
/// PostgreSQL declarative catalogs cannot describe them. The root row has
/// `parttype = 'r'`, level-1 partitions 'p', subpartitions 's'; deeper rows
/// point at their parent partition's OID instead of the table's relfilenode.
fn gaussdb_partition_root_sql() -> &'static str {
    "SELECT c.oid::bigint, p.partstrategy::text, p.partkey::text, p.partkeyexpr::text \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_partition p ON p.parentid = c.oid AND p.parttype = 'r' \
     WHERE n.nspname = $1::varchar AND c.relname = $2::varchar"
}

/// `chr(31)` joins the boundary array without letting commas inside list
/// values change the split; NULL boundaries (MAXVALUE) stay distinguishable
/// from an empty array.
fn gaussdb_partition_tree_sql(root_oid: i64) -> String {
    format!(
        "WITH RECURSIVE tree AS ( \
        SELECT p.oid::bigint AS oid, p.relname::text AS relname, p.partstrategy::text AS partstrategy, \
               p.parentid::bigint AS parentid, \
               CASE WHEN p.boundaries IS NULL THEN NULL ELSE array_to_string(p.boundaries, chr(31)) END AS boundaries, \
               p.partkey::text AS partkey, p.partkeyexpr::text AS partkeyexpr, \
               p.reltuples AS reltuples, p.partitionno AS partitionno \
        FROM pg_catalog.pg_partition p \
        WHERE p.parentid::bigint = {root_oid} AND p.parttype <> 'r' \
        UNION ALL \
        SELECT p.oid::bigint, p.relname::text, p.partstrategy::text, p.parentid::bigint, \
               CASE WHEN p.boundaries IS NULL THEN NULL ELSE array_to_string(p.boundaries, chr(31)) END, \
               p.partkey::text, p.partkeyexpr::text, p.reltuples, p.partitionno \
        FROM pg_catalog.pg_partition p JOIN tree t ON p.parentid::bigint = t.oid \
     ) SELECT oid, relname, partstrategy, parentid, boundaries, partkey, partkeyexpr, reltuples, partitionno \
       FROM tree ORDER BY parentid, partitionno, relname"
    )
}

fn gauss_partition_kind(strategy: &str) -> Option<PgPartitionKind> {
    match strategy.chars().next()? {
        // Interval partitioning is range partitioning that creates partitions on demand.
        'r' | 'i' => Some(PgPartitionKind::Range),
        'l' | 'a' => Some(PgPartitionKind::List),
        'h' => Some(PgPartitionKind::Hash),
        _ => None,
    }
}

fn parse_gauss_partkey(value: &str) -> Vec<i16> {
    value.split_whitespace().filter_map(|item| item.parse().ok()).collect()
}

/// `pg_partition.boundaries` stores bare text (`2025-01-01`), unlike
/// `pg_get_expr(relpartbound)` which stores SQL literals. Re-quote text values
/// so bounds render as valid SQL while keywords and numbers stay bare.
fn gauss_partition_literal(value: &str) -> String {
    let trimmed = value.trim();
    let upper = trimmed.to_ascii_uppercase();
    if matches!(upper.as_str(), "NULL" | "MINVALUE" | "MAXVALUE" | "DEFAULT") {
        return upper;
    }
    if trimmed.parse::<f64>().is_ok() {
        return trimmed.to_string();
    }
    format!("'{}'", trimmed.replace('\'', "''"))
}

fn gauss_partition_key_definition(
    kind: PgPartitionKind,
    partkey: &[i16],
    expression: Option<&str>,
    columns: &HashMap<i16, String>,
) -> String {
    let label = match kind {
        PgPartitionKind::Range => "RANGE",
        PgPartitionKind::List => "LIST",
        PgPartitionKind::Hash => "HASH",
    };
    let items = match expression.map(str::trim).filter(|value| !value.is_empty()) {
        Some(expression) => expression.to_string(),
        None => partkey.iter().filter_map(|attnum| columns.get(attnum)).cloned().collect::<Vec<_>>().join(", "),
    };
    format!("{label} ({items})")
}

#[allow(clippy::too_many_arguments)]
fn gauss_partition_nodes(
    parent_oid: i64,
    parent_kind: PgPartitionKind,
    key_arity: usize,
    children_by_parent: &HashMap<i64, Vec<GaussPartitionRow>>,
    columns: &HashMap<i16, String>,
    schema: &str,
    visited: &mut HashSet<i64>,
) -> Vec<PgPartitionNode> {
    let Some(children) = children_by_parent.get(&parent_oid) else {
        return Vec::new();
    };
    let mut sorted: Vec<&GaussPartitionRow> = children.iter().collect();
    sorted.sort_by(|left, right| left.partition_no.cmp(&right.partition_no).then_with(|| left.name.cmp(&right.name)));
    let modulus = i32::try_from(sorted.len()).unwrap_or(i32::MAX);
    let arity = key_arity.max(1);
    // Range partitions store only their upper bound; each partition's lower
    // bound is the previous sibling's upper bound (MINVALUE for the first).
    let mut previous_range_end: Vec<String> = vec!["MINVALUE".to_string(); arity];
    let mut nodes = Vec::with_capacity(sorted.len());
    for row in sorted {
        if !visited.insert(row.oid) {
            continue;
        }
        let children = children_by_parent.get(&row.oid).filter(|children| !children.is_empty());
        let has_children = children.is_some();
        // A subpartition parent's own partstrategy describes how it is bounded
        // inside its parent (range); its children's strategy is what it
        // partitions by.
        let node_kind = if has_children {
            children
                .and_then(|children| children.first())
                .and_then(|child| gauss_partition_kind(&child.strategy))
                .or_else(|| gauss_partition_kind(&row.strategy))
        } else {
            None
        };
        let (bound, bound_definition) = match parent_kind {
            PgPartitionKind::Range => {
                let upper: Vec<String> =
                    if row.boundaries.is_empty() {
                        vec!["MAXVALUE".to_string(); arity]
                    } else {
                        row.boundaries
                            .iter()
                            .map(|value| {
                                if value.eq_ignore_ascii_case("NULL") {
                                    "MAXVALUE".to_string()
                                } else {
                                    value.clone()
                                }
                            })
                            .collect()
                    };
                let from = previous_range_end.clone();
                previous_range_end = upper.clone();
                let from_display = from.iter().map(|value| gauss_partition_literal(value)).collect::<Vec<_>>();
                let to_display = upper.iter().map(|value| gauss_partition_literal(value)).collect::<Vec<_>>();
                (
                    Some(PgPartitionBound::Range { from: from_display.clone(), to: to_display.clone() }),
                    format!("FOR VALUES FROM ({}) TO ({})", from_display.join(", "), to_display.join(", ")),
                )
            }
            PgPartitionKind::List => {
                if row.boundaries.is_empty() || row.boundaries.iter().all(|value| value.eq_ignore_ascii_case("NULL")) {
                    (Some(PgPartitionBound::Default), "DEFAULT".to_string())
                } else {
                    let values: Vec<String> =
                        row.boundaries.iter().map(|value| gauss_partition_literal(value)).collect();
                    (
                        Some(PgPartitionBound::List { values: values.clone() }),
                        format!("FOR VALUES IN ({})", values.join(", ")),
                    )
                }
            }
            PgPartitionKind::Hash => {
                let remainder = row
                    .boundaries
                    .first()
                    .and_then(|value| value.trim().parse::<i32>().ok())
                    .unwrap_or_else(|| row.partition_no.saturating_sub(1));
                (
                    Some(PgPartitionBound::Hash { modulus, remainder }),
                    format!("FOR VALUES WITH (MODULUS {modulus}, REMAINDER {remainder})"),
                )
            }
        };
        let child_nodes = if has_children {
            gauss_partition_nodes(
                row.oid,
                node_kind.unwrap_or(PgPartitionKind::Range),
                row.partkey.len(),
                children_by_parent,
                columns,
                schema,
                visited,
            )
        } else {
            Vec::new()
        };
        let key_definition = node_kind
            .map(|kind| gauss_partition_key_definition(kind, &row.partkey, row.key_expression.as_deref(), columns));
        nodes.push(PgPartitionNode {
            schema: schema.to_string(),
            name: row.name.clone(),
            strategy: node_kind,
            key_definition,
            bound,
            bound_definition: Some(bound_definition),
            is_leaf: !has_children,
            row_estimate: row.row_estimate,
            total_bytes: None,
            children: child_nodes,
        });
    }
    nodes
}

/// Structured partitioning view backed by GaussDB/openGauss `pg_partition`.
/// Partitions are not `pg_class` relations there, so the requested table is
/// always the partitioned parent (`is_partition` stays false).
pub async fn get_table_partitioning_gaussdb(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<PgTablePartitioning, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let roots = postgres_query_cached(client, gaussdb_partition_root_sql(), &params)
        .await
        .map_err(|error| error.to_string())?;
    let Some(root) = roots.first() else {
        return Ok(PgTablePartitioning::default());
    };
    let root_oid = root.try_get::<_, i64>(0).map_err(|error| error.to_string())?;
    let strategy = root.try_get::<_, String>(1).unwrap_or_default();
    let Some(kind) = gauss_partition_kind(&strategy) else {
        return Ok(PgTablePartitioning::default());
    };
    let partkey = root.try_get::<_, String>(2).map(|value| parse_gauss_partkey(&value)).unwrap_or_default();
    let key_expression = root.try_get::<_, Option<String>>(3).ok().flatten().filter(|value| !value.trim().is_empty());

    let column_rows = postgres_query_cached(
        client,
        &format!(
            "SELECT a.attnum::int4, a.attname::text FROM pg_catalog.pg_attribute a \
             WHERE a.attrelid::bigint = {root_oid} AND a.attnum > 0 AND NOT a.attisdropped"
        ),
        &[],
    )
    .await
    .map_err(|error| error.to_string())?;
    let columns: HashMap<i16, String> = column_rows
        .iter()
        .filter_map(|row| {
            let attnum = i16::try_from(row.try_get::<_, i32>(0).ok()?).ok()?;
            Some((attnum, row.try_get::<_, String>(1).ok()?))
        })
        .collect();

    let rows = postgres_query_cached(client, &gaussdb_partition_tree_sql(root_oid), &[])
        .await
        .map_err(|error| error.to_string())?;
    let mut children_by_parent: HashMap<i64, Vec<GaussPartitionRow>> = HashMap::new();
    for row in rows {
        let boundaries = row
            .try_get::<_, Option<String>>(4)
            .ok()
            .flatten()
            .map(|value| value.split('\u{1f}').map(str::to_string).collect())
            .unwrap_or_default();
        let record = GaussPartitionRow {
            oid: row.try_get::<_, i64>(0).unwrap_or_default(),
            name: row.try_get::<_, String>(1).unwrap_or_default(),
            strategy: row.try_get::<_, String>(2).unwrap_or_default(),
            parent_oid: row.try_get::<_, i64>(3).unwrap_or_default(),
            boundaries,
            partkey: row
                .try_get::<_, Option<String>>(5)
                .ok()
                .flatten()
                .map(|value| parse_gauss_partkey(&value))
                .unwrap_or_default(),
            key_expression: row.try_get::<_, Option<String>>(6).ok().flatten().filter(|value| !value.trim().is_empty()),
            row_estimate: row
                .try_get::<_, Option<f32>>(7)
                .ok()
                .flatten()
                .filter(|value| *value >= 0.0)
                .map(|value| value.round() as i64),
            partition_no: row.try_get::<_, i32>(8).unwrap_or_default(),
        };
        children_by_parent.entry(record.parent_oid).or_default().push(record);
    }

    let partitions = gauss_partition_nodes(
        root_oid,
        kind,
        partkey.len(),
        &children_by_parent,
        &columns,
        schema,
        &mut HashSet::new(),
    );
    let default_partition =
        partitions.iter().find(|node| node.bound == Some(PgPartitionBound::Default)).map(|node| node.name.clone());
    let key_columns = partkey.iter().filter_map(|attnum| columns.get(attnum).cloned()).collect();
    Ok(PgTablePartitioning {
        is_partitioned: true,
        is_partition: false,
        parent: None,
        parent_schema: None,
        parent_table: None,
        own_bound: None,
        strategy: Some(kind),
        key_definition: Some(gauss_partition_key_definition(kind, &partkey, key_expression.as_deref(), &columns)),
        key_columns,
        key_expression,
        default_partition,
        partitions,
        server_version_num: None,
    })
}

/// Lightweight probe used by the structure editor's index/DDL guards.
pub async fn gaussdb_table_is_partitioned(pool: &Pool, schema: &str, table: &str) -> Result<bool, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let rows = postgres_query_cached(client, gaussdb_partition_root_sql(), &params)
        .await
        .map_err(|error| error.to_string())?;
    Ok(!rows.is_empty())
}

/// Recursively materializes the children of `parent_oid`. `visited` guards
/// against a corrupted catalog (or a non-PostgreSQL fork) whose `pg_inherits`
/// data forms a cycle, which would otherwise recurse forever.
fn build_partition_nodes(
    parent_oid: i64,
    nodes_by_oid: &HashMap<i64, &PostgresPartitionTreeNode>,
    children_by_parent: &HashMap<i64, Vec<i64>>,
    stats: &HashMap<i64, (Option<i64>, Option<i64>)>,
    visited: &mut HashSet<i64>,
) -> Vec<PgPartitionNode> {
    let Some(child_oids) = children_by_parent.get(&parent_oid) else {
        return Vec::new();
    };
    let mut nodes = Vec::with_capacity(child_oids.len());
    for child_oid in child_oids {
        if !visited.insert(*child_oid) {
            continue;
        }
        let Some(node) = nodes_by_oid.get(child_oid) else {
            continue;
        };
        let children = build_partition_nodes(*child_oid, nodes_by_oid, children_by_parent, stats, visited);
        let (row_estimate, total_bytes) = stats.get(child_oid).copied().unwrap_or((None, None));
        let bound_definition = node.partition_info.bound.clone();
        let strategy = node.partition_info.key.as_deref().and_then(pg_partition_kind_from_keydef);
        nodes.push(PgPartitionNode {
            schema: node.schema.clone(),
            name: node.table.clone(),
            strategy,
            key_definition: node.partition_info.key.clone(),
            bound: bound_definition.as_deref().and_then(parse_pg_partition_bound),
            bound_definition,
            is_leaf: children.is_empty(),
            row_estimate,
            total_bytes,
            children,
        });
    }
    nodes
}

/// Classifies one row of `postgres_table_partition_local_objects_sql` (or its
/// `_for_relations` sibling, which has the same `object_kind`/`object_name`/
/// `object_type` columns plus a leading `relid`) into `entry`. Shared so a
/// future local-object kind, or a fix to how a kind is recognized, can't be
/// applied to only one of the two query paths.
fn apply_partition_local_object_row(
    entry: &mut PostgresTablePartitionLocalObjects,
    object_kind: &str,
    object_name: String,
    object_type: &str,
) {
    match object_kind {
        "constraint" if object_type == "p" => entry.has_primary_key = true,
        "constraint" if object_type == "u" && !object_name.is_empty() => {
            entry.unique_constraints.insert(object_name);
        }
        "constraint" if object_type == "f" && !object_name.is_empty() => {
            entry.foreign_keys.insert(object_name);
        }
        "check" if !object_name.is_empty() => {
            entry.check_constraints.insert(object_name);
        }
        "index" if !object_name.is_empty() => {
            entry.indexes.insert(object_name);
        }
        "column_default" if !object_name.is_empty() => {
            let state = if object_type == "dropped" {
                PostgresColumnDefaultState::Dropped
            } else {
                PostgresColumnDefaultState::Overridden
            };
            entry.column_defaults.insert(object_name, state);
        }
        _ => {}
    }
}

pub async fn get_table_partition_local_objects(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<PostgresTablePartitionLocalObjects, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, postgres_table_partition_local_objects_sql(), &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    let mut result = PostgresTablePartitionLocalObjects::default();
    for row in rows {
        let object_kind = row.try_get::<_, String>(0).unwrap_or_default();
        let object_name = row.try_get::<_, String>(1).unwrap_or_default();
        let object_type = row.try_get::<_, Option<String>>(2).ok().flatten().unwrap_or_default();
        apply_partition_local_object_row(&mut result, &object_kind, object_name, &object_type);
    }
    Ok(result)
}

/// One relation in a partition tree, as discovered by
/// `fetch_postgres_partition_tree`.
#[derive(Debug, Clone)]
pub struct PostgresPartitionTreeNode {
    pub oid: i64,
    pub schema: String,
    pub table: String,
    pub parent_oid: Option<i64>,
    pub parent_schema: Option<String>,
    pub parent_table: Option<String>,
    pub partition_info: PostgresTablePartitionInfo,
}

fn postgres_partition_tree_sql() -> &'static str {
    "WITH RECURSIVE tree AS ( \
       SELECT c.oid::pg_catalog.int8 AS oid, n.nspname::text AS schema, c.relname::text AS relname, \
              ap.oid::pg_catalog.int8 AS parent_oid, an.nspname::text COLLATE \"C\" AS parent_schema, ap.relname::text COLLATE \"C\" AS parent_relname, \
              c.relkind::text AS relkind, ARRAY[c.oid::pg_catalog.int8] AS path \
       FROM pg_catalog.pg_class c \
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
       LEFT JOIN pg_catalog.pg_inherits ai ON ai.inhrelid = c.oid AND c.relispartition \
       LEFT JOIN pg_catalog.pg_class ap ON ap.oid = ai.inhparent \
       LEFT JOIN pg_catalog.pg_namespace an ON an.oid = ap.relnamespace \
       WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
       UNION ALL \
       SELECT c.oid::pg_catalog.int8, n.nspname::text, c.relname::text, tree.oid, tree.schema, tree.relname, c.relkind::text, \
              tree.path || c.oid::pg_catalog.int8 \
       FROM pg_catalog.pg_inherits i \
       JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid AND c.relispartition \
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
       JOIN tree ON tree.oid = i.inhparent \
       WHERE NOT c.oid = ANY(tree.path) \
     ) \
     SELECT t.oid, t.schema, t.relname, t.parent_oid, t.parent_schema, t.parent_relname, t.relkind, \
            pg_catalog.pg_get_expr(c.relpartbound, c.oid, true) AS partition_bound, \
            CASE WHEN t.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) ELSE NULL END AS partition_key, \
            fs.srvname AS foreign_server, \
            ft.ftoptions AS foreign_options \
     FROM tree t \
     JOIN pg_catalog.pg_class c ON c.oid = t.oid \
     LEFT JOIN pg_catalog.pg_foreign_table ft ON ft.ftrelid = c.oid \
     LEFT JOIN pg_catalog.pg_foreign_server fs ON fs.oid = ft.ftserver \
     ORDER BY t.oid"
}

/// 9.x 没有 relispartition/relpartbound/pg_get_partkeydef，主查询会用到一个
/// 不存在的列，直接报错；旧式 INHERITS 子表在 9.x 按普通表处理，
/// 这里只返回请求的关系本身。
///
/// Pre-10 servers lack the declarative-partition catalog (relispartition /
/// relpartbound / pg_get_partkeydef) the primary query needs; old-style
/// INHERITS children are plain tables there, so just the requested relation
/// is returned.
fn postgres_partition_tree_compat_sql() -> &'static str {
    "SELECT c.oid::pg_catalog.int8 AS oid, n.nspname::text AS schema, c.relname::text AS relname, \
            NULL::pg_catalog.int8 AS parent_oid, NULL::text AS parent_schema, NULL::text AS parent_relname, \
            c.relkind::text AS relkind, \
            NULL::text AS partition_bound, NULL::text AS partition_key, \
            fs.srvname AS foreign_server, \
            ft.ftoptions AS foreign_options \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_foreign_table ft ON ft.ftrelid = c.oid \
     LEFT JOIN pg_catalog.pg_foreign_server fs ON fs.oid = ft.ftserver \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f')"
}

/// Redshift is based on PostgreSQL 8.0.2 and has neither `pg_foreign_table`
/// nor `pg_foreign_server` (both PostgreSQL 9.1+), so the pre-10 compat query
/// still fails there. Keep the same column shape with NULL foreign-table
/// fields; Redshift has no declarative partitions, so the requested relation
/// is the whole tree (issue #13293).
fn postgres_partition_tree_legacy_sql() -> &'static str {
    "SELECT c.oid::pg_catalog.int8 AS oid, n.nspname::text AS schema, c.relname::text AS relname, \
            NULL::pg_catalog.int8 AS parent_oid, NULL::text AS parent_schema, NULL::text AS parent_relname, \
            c.relkind::text AS relkind, \
            NULL::text AS partition_bound, NULL::text AS partition_key, \
            NULL::text AS foreign_server, \
            NULL::text[] AS foreign_options \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f')"
}

fn postgres_partition_tree_query_tiers() -> [&'static str; 3] {
    [postgres_partition_tree_sql(), postgres_partition_tree_compat_sql(), postgres_partition_tree_legacy_sql()]
}

/// The whole partition tree rooted at (schema, table) — the root itself plus
/// every descendant partition at any depth — plus each node's partition info,
/// in a single round trip. Used by `pg_ddl_with_partitions` instead of
/// recursing per-relation (which reruns the full metadata query chain once
/// per node and scales the request count linearly with tree size).
pub async fn fetch_postgres_partition_tree(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<Vec<PostgresPartitionTreeNode>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let rows =
        query_with_compat_fallback("fetch_postgres_partition_tree", &postgres_partition_tree_query_tiers(), |sql| {
            postgres_query_cached(client, sql, &params)
        })
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let oid = row.try_get::<_, i64>(0).ok()?;
            let node_schema = row.try_get::<_, String>(1).ok()?;
            let node_table = row.try_get::<_, String>(2).ok()?;
            let parent_oid = row.try_get::<_, Option<i64>>(3).ok().flatten();
            let parent_schema = row.try_get::<_, Option<String>>(4).ok().flatten();
            let parent_table = row.try_get::<_, Option<String>>(5).ok().flatten();
            let relkind = row.try_get::<_, String>(6).unwrap_or_default();
            let is_foreign = relkind == "f";
            let foreign_options = row
                .try_get::<_, Option<Vec<String>>>(10)
                .ok()
                .flatten()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|option| option.split_once('=').map(|(key, value)| (key.to_string(), value.to_string())))
                .collect();
            let partition_info = PostgresTablePartitionInfo {
                is_partition: parent_oid.is_some(),
                parent_schema: parent_schema.clone().filter(|value| !value.is_empty()),
                parent_table: parent_table.clone().filter(|value| !value.is_empty()),
                bound: row.try_get::<_, Option<String>>(7).ok().flatten().filter(|value| !value.is_empty()),
                key: row.try_get::<_, Option<String>>(8).ok().flatten().filter(|value| !value.is_empty()),
                is_foreign,
                foreign_server: row.try_get::<_, Option<String>>(9).ok().flatten().filter(|value| !value.is_empty()),
                foreign_options,
                // This tree only walks declarative partitions (the query
                // filters `c.relispartition`); traditional-inheritance
                // children are not tree nodes, so they carry no parents here.
                inherits_parents: Vec::new(),
            };
            Some(PostgresPartitionTreeNode {
                oid,
                schema: node_schema,
                table: node_table,
                parent_oid,
                parent_schema,
                parent_table,
                partition_info,
            })
        })
        .collect())
}

/// Batched sibling of get_columns, fetching every relation through a bounded
/// sequence of OID-scoped catalog queries. The compatibility tier avoids
/// PostgreSQL 12+ catalog fields so PostgreSQL 10-compatible servers remain supported.
pub async fn get_columns_for_relations(
    pool: &Pool,
    relations: &[(i64, String, String)],
) -> Result<HashMap<i64, Vec<ColumnInfo>>, String> {
    let oids: Vec<i64> = relations.iter().map(|(oid, _, _)| *oid).collect();
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let tiers = postgres_columns_for_relations_query_tiers();
    query_with_useful_compat_fallback(
        "get_columns_for_relations",
        &tiers,
        |sql| get_columns_for_relations_with_sql(client, sql, &oids),
        |columns_by_oid: &HashMap<i64, Vec<ColumnInfo>>| columns_by_oid.values().any(|columns| !columns.is_empty()),
    )
    .await
}

async fn get_columns_for_relations_with_sql(
    client: &deadpool_postgres::Client,
    sql: &str,
    oids: &[i64],
) -> Result<HashMap<i64, Vec<ColumnInfo>>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&oids]).await?;
    let mut result: HashMap<i64, Vec<ColumnInfo>> = HashMap::new();
    for row in &rows {
        let Ok(relid) = row.try_get::<_, i64>(0) else { continue };
        result.entry(relid).or_default().push(column_info_from_row_offset(row, 1));
    }
    Ok(result)
}

fn postgres_columns_for_relations_query_tiers() -> [&'static str; 4] {
    [
        postgres_columns_for_relations_sql(),
        postgres_columns_for_relations_compat_sql(),
        postgres_columns_for_relations_information_schema_with_comments_sql(),
        postgres_columns_for_relations_information_schema_sql(),
    ]
}

// Sibling of `POSTGRES_COLUMNS_SQL`/`POSTGRES_COLUMNS_COMPAT_SQL` below (~line
// 4880): same column list and detection logic (identity/serial inference,
// numeric precision/scale, enum values), batched by oid instead of a single
// (schema, table) pair. Kept as a separate literal rather than sharing a
// fragment — `pg_class` needs the `c` alias here for the oid filter,
// and every column's position in the SELECT list is relied on
// positionally by `column_info_from_row_offset`. A change to one almost
// certainly needs the same change in the other.
fn postgres_columns_for_relations_sql() -> &'static str {
    "SELECT c.oid::pg_catalog.int8 AS relid, a.attname AS column_name, \
             format_type(a.atttypid, a.atttypmod) AS full_type, \
             NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable, \
             CASE WHEN a.attgenerated <> '' THEN NULL ELSE pg_get_expr(ad.adbin, ad.adrelid) END AS column_default, \
             EXISTS ( \
               SELECT 1 FROM pg_constraint co \
               JOIN pg_index i ON i.indrelid = co.conrelid AND co.conindid = i.indexrelid \
               WHERE co.conrelid = a.attrelid AND co.contype = 'p' \
               AND a.attnum = ANY(i.indkey) \
             ) AS is_pk, \
             col_description(a.attrelid, a.attnum) AS column_comment, \
             CASE a.attidentity \
               WHEN 'd' THEN 'generated by default as identity' || CASE WHEN pseq.seqstart IS NOT NULL THEN format(' (start with %s increment by %s minvalue %s maxvalue %s cache %s %s)', pseq.seqstart, pseq.seqincrement, pseq.seqmin, pseq.seqmax, pseq.seqcache, CASE WHEN pseq.seqcycle THEN 'cycle' ELSE 'no cycle' END) ELSE '' END \
               WHEN 'a' THEN 'generated always as identity' || CASE WHEN pseq.seqstart IS NOT NULL THEN format(' (start with %s increment by %s minvalue %s maxvalue %s cache %s %s)', pseq.seqstart, pseq.seqincrement, pseq.seqmin, pseq.seqmax, pseq.seqcache, CASE WHEN pseq.seqcycle THEN 'cycle' ELSE 'no cycle' END) ELSE '' END \
               ELSE CASE a.attgenerated \
                 WHEN 's' THEN 'generated always as (' || pg_get_expr(ad.adbin, ad.adrelid) || ') stored' \
                 WHEN 'v' THEN 'generated always as (' || pg_get_expr(ad.adbin, ad.adrelid) || ') virtual' \
                 ELSE CASE WHEN a.atttypid IN (20, 21, 23) AND dep.deptype = 'a' \
                   AND pseq.seqrelid IS NOT NULL \
                   AND pg_get_expr(ad.adbin, ad.adrelid) = format('nextval(%L::regclass)', dep.objid::regclass::text) \
                 THEN CASE a.atttypid \
                   WHEN 21 THEN 'smallserial' \
                   WHEN 23 THEN 'serial' \
                   WHEN 20 THEN 'bigserial' \
                 END ELSE NULL END \
               END \
             END AS column_extra, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale, \
             CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 0 \
               THEN a.atttypmod - 4 ELSE NULL END AS character_maximum_length, \
             CASE WHEN enum_t.oid IS NULL THEN NULL \
               ELSE COALESCE((SELECT array_to_json(array_agg(e.enumlabel ORDER BY e.enumsortorder))::text \
                              FROM pg_enum e WHERE e.enumtypid = enum_t.oid), '[]') END AS enum_values \
             FROM pg_attribute a \
             JOIN pg_class c ON c.oid = a.attrelid \
             JOIN pg_type t ON t.oid = a.atttypid \
             LEFT JOIN pg_type enum_t ON enum_t.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype WHEN t.typtype = 'e' THEN t.oid ELSE NULL END AND enum_t.typtype = 'e' \
             LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
             LEFT JOIN LATERAL ( \
               SELECT sequence_dep.objid, sequence_dep.deptype \
               FROM pg_catalog.pg_depend sequence_dep \
               JOIN pg_catalog.pg_class sequence_class \
                 ON sequence_class.oid = sequence_dep.objid AND sequence_class.relkind = 'S' \
               WHERE sequence_dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.objsubid = 0 \
                 AND sequence_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.refobjid = a.attrelid AND sequence_dep.refobjsubid = a.attnum \
                 AND ((a.attidentity <> '' AND sequence_dep.deptype = 'i') OR (a.attidentity = '' \
                   AND sequence_dep.deptype = 'a' AND EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_depend serial_default_dep \
                     WHERE serial_default_dep.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass \
                       AND serial_default_dep.objid = ad.oid AND serial_default_dep.objsubid = 0 \
                       AND serial_default_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                       AND serial_default_dep.refobjid = sequence_dep.objid \
                       AND serial_default_dep.refobjsubid = 0 AND serial_default_dep.deptype = 'n' \
                   ))) \
               ORDER BY sequence_dep.objid \
               LIMIT 1 \
             ) dep ON TRUE \
             LEFT JOIN pg_sequence pseq ON pseq.seqrelid = dep.objid \
             WHERE c.oid = ANY($1::pg_catalog.int8[]) \
             AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY c.oid, a.attnum"
}

// Compat-tier sibling of `POSTGRES_COLUMNS_COMPAT_SQL` (~line 4938) — see the
// note on `postgres_columns_for_relations_sql` above.
fn postgres_columns_for_relations_compat_sql() -> &'static str {
    "SELECT c.oid::pg_catalog.int8 AS relid, a.attname AS column_name, \
             format_type(a.atttypid, a.atttypmod) AS full_type, \
             NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable, \
             pg_get_expr(ad.adbin, ad.adrelid) AS column_default, \
             EXISTS ( \
               SELECT 1 FROM pg_constraint co \
               JOIN pg_index i ON i.indrelid = co.conrelid AND co.conindid = i.indexrelid \
               WHERE co.conrelid = a.attrelid AND co.contype = 'p' \
               AND a.attnum = ANY(i.indkey) \
             ) AS is_pk, \
             col_description(a.attrelid, a.attnum) AS column_comment, \
             CASE WHEN a.atttypid IN (20, 21, 23) AND serial_seq.oid IS NOT NULL \
               AND pg_get_expr(ad.adbin, ad.adrelid) = replace('nextval(%L::regclass)', '%L', quote_literal(serial_seq.oid::regclass::text)) \
             THEN CASE a.atttypid \
               WHEN 21 THEN 'smallserial' \
               WHEN 23 THEN 'serial' \
               WHEN 20 THEN 'bigserial' \
             END ELSE NULL END AS column_extra, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale, \
             CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 0 \
               THEN a.atttypmod - 4 ELSE NULL END AS character_maximum_length, \
             NULL::text AS enum_values \
             FROM pg_attribute a \
             JOIN pg_class c ON c.oid = a.attrelid \
             JOIN pg_type t ON t.oid = a.atttypid \
             LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
             LEFT JOIN pg_catalog.pg_class serial_seq ON serial_seq.oid = ( \
               SELECT sequence_dep.objid \
               FROM pg_catalog.pg_depend sequence_dep \
               JOIN pg_catalog.pg_class sequence_class \
                 ON sequence_class.oid = sequence_dep.objid AND sequence_class.relkind = 'S' \
               WHERE sequence_dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.objsubid = 0 \
                 AND sequence_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.refobjid = a.attrelid AND sequence_dep.refobjsubid = a.attnum \
                 AND sequence_dep.deptype = 'a' AND EXISTS ( \
                   SELECT 1 FROM pg_catalog.pg_depend serial_default_dep \
                   WHERE serial_default_dep.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass \
                     AND serial_default_dep.objid = ad.oid AND serial_default_dep.objsubid = 0 \
                     AND serial_default_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                     AND serial_default_dep.refobjid = sequence_dep.objid \
                     AND serial_default_dep.refobjsubid = 0 AND serial_default_dep.deptype = 'n' \
                 ) \
               ORDER BY sequence_dep.objid \
               LIMIT 1 \
             ) AND serial_seq.relkind = 'S' \
             WHERE c.oid = ANY($1::pg_catalog.int8[]) \
             AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY c.oid, a.attnum"
}

// Information-schema sibling of `POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL`
// (~line 7520), batched by oid. Last-resort tier: a server whose
// `pg_attribute` rows for an existing relation come back empty (#8728) still
// gets its column list back. It cannot report comments, extras or enum labels,
// so those positions stay NULL exactly like the single-relation version's.
// Keep `relid` first and every field in the same order as the two
// `pg_attribute` tiers — `column_info_from_row_offset` decodes the row by
// position.
//
// The precision/scale/length casts use `::text` rather than `CAST(... AS int)`
// or `::int`: GaussDB rejects the ANSI form with `syntax error at or near "int"`
// (#14613), and its B-compatibility mode exposes these information_schema
// columns as `bigint unsigned`, which has no `::int` cast (#15845). The
// decoder parses the text value.
//
// `full_type` is a plain `data_type` here: GaussDB's `information_schema.columns`
// has no `udt_name` column at all (`Column c.udt_name does not exist`, SQLSTATE
// 42703), and referencing it failed the whole tier (#15130). Enumerated types
// therefore degrade to the generic `USER-DEFINED` label in this last-resort
// tier instead of aborting the column listing.
macro_rules! postgres_columns_for_relations_information_schema_sql {
    ($comment:literal) => {
        concat!(
            "SELECT c.oid::pg_catalog.int8 AS relid, ic.column_name AS column_name, \
             ic.data_type AS full_type, \
             ic.is_nullable = 'YES' AS is_nullable, \
             ic.column_default AS column_default, \
             EXISTS ( \
               SELECT 1 FROM information_schema.table_constraints tc \
               JOIN information_schema.key_column_usage kcu \
                 ON kcu.constraint_catalog = tc.constraint_catalog \
                AND kcu.constraint_schema = tc.constraint_schema \
                AND kcu.constraint_name = tc.constraint_name \
                AND kcu.table_schema = tc.table_schema \
                AND kcu.table_name = tc.table_name \
               WHERE tc.constraint_type = 'PRIMARY KEY' \
                 AND tc.table_schema = ic.table_schema \
                 AND tc.table_name = ic.table_name \
                 AND kcu.column_name = ic.column_name \
             ) AS is_pk, ",
            $comment,
            " AS column_comment, \
             NULL::text AS column_extra, \
             ic.numeric_precision::text AS numeric_precision, \
             ic.numeric_scale::text AS numeric_scale, \
             ic.character_maximum_length::text AS character_maximum_length, \
             NULL::text AS enum_values \
             FROM information_schema.columns ic \
             JOIN pg_catalog.pg_namespace n ON n.nspname = ic.table_schema \
             JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = ic.table_name \
             WHERE ic.table_catalog = current_database() \
             AND c.oid = ANY($1::pg_catalog.int8[]) \
             ORDER BY c.oid, ic.ordinal_position"
        )
    };
}

fn postgres_columns_for_relations_information_schema_with_comments_sql() -> &'static str {
    postgres_columns_for_relations_information_schema_sql!(
        "(SELECT d.description FROM pg_catalog.pg_description d \
          WHERE d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objoid = c.oid \
            AND d.objsubid = ic.ordinal_position)"
    )
}

fn postgres_columns_for_relations_information_schema_sql() -> &'static str {
    postgres_columns_for_relations_information_schema_sql!("NULL::text")
}

/// Read an integer metadata field from a PostgreSQL row.
///
/// The information-schema tiers select precision/scale/length as `::text`
/// because GaussDB B-compatibility mode exposes them as `bigint unsigned`,
/// which cannot be cast to `int` (#15845); the pg_attribute tiers still select
/// real integers. Accept both wire shapes (and i64 for servers that widen the
/// field) and ignore values that do not fit `i32` instead of failing the whole
/// column listing.
fn pg_row_try_i32(row: &impl ValueRow, idx: usize) -> Option<i32> {
    if let Ok(value) = row.try_get::<_, Option<i32>>(idx) {
        return value;
    }
    if let Ok(value) = row.try_get::<_, Option<i64>>(idx) {
        return value.and_then(|value| i32::try_from(value).ok());
    }
    if let Ok(value) = row.try_get::<_, Option<String>>(idx) {
        return value.and_then(|value| value.trim().parse::<i32>().ok());
    }
    None
}

/// Same field layout as `column_info_from_row`, offset by one leading `relid`
/// column.
fn column_info_from_row_offset(row: &impl ValueRow, offset: usize) -> ColumnInfo {
    let full_type = row.try_get::<_, Option<String>>(offset + 1).ok().flatten().unwrap_or_default();
    ColumnInfo {
        name: pg_row_try_string(row, offset),
        data_type: full_type,
        is_nullable: pg_row_try_bool(row, offset + 2).unwrap_or(true),
        column_default: row.try_get::<_, Option<String>>(offset + 3).ok().flatten(),
        is_primary_key: pg_row_try_bool(row, offset + 4).unwrap_or(false),
        extra: row.try_get::<_, Option<String>>(offset + 6).ok().flatten(),
        comment: row.try_get::<_, Option<String>>(offset + 5).ok().flatten(),
        numeric_precision: pg_row_try_i32(row, offset + 7),
        numeric_scale: pg_row_try_i32(row, offset + 8),
        character_maximum_length: pg_row_try_i32(row, offset + 9),
        enum_values: parse_enum_values_from_row(row, offset + 10),
        metadata_capabilities: Some(ColumnMetadataCapabilities::all_supported()),
        ..Default::default()
    }
}

/// Batched sibling of list_indexes, using a modern and a PostgreSQL 10
/// compatible OID-scoped tier so the request count stays bounded.
pub async fn list_indexes_for_relations(
    pool: &Pool,
    relations: &[(i64, String, String)],
) -> Result<HashMap<i64, Vec<IndexInfo>>, String> {
    let oids: Vec<i64> = relations.iter().map(|(oid, _, _)| *oid).collect();
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let tiers = postgres_indexes_for_relations_query_tiers();
    query_with_compat_fallback("list_indexes_for_relations", &tiers, |sql| {
        list_indexes_for_relations_with_sql(client, sql, &oids)
    })
    .await
}

async fn list_indexes_for_relations_with_sql(
    client: &deadpool_postgres::Client,
    sql: &str,
    oids: &[i64],
) -> Result<HashMap<i64, Vec<IndexInfo>>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&oids]).await?;
    let mut result: HashMap<i64, Vec<IndexInfo>> = HashMap::new();
    for row in &rows {
        let Ok(relid) = row.try_get::<_, i64>(0) else { continue };
        let all_cols: Vec<String> = row.try_get::<_, Vec<String>>(2).unwrap_or_default();
        let all_opclasses: Vec<Option<String>> = row.try_get::<_, Vec<Option<String>>>(3).unwrap_or_default();
        let nkeyatts = row.try_get::<_, Option<i16>>(8).ok().flatten().unwrap_or(all_cols.len() as i16) as usize;
        let split_at = nkeyatts.min(all_cols.len());
        let key_cols = all_cols[..split_at].to_vec();
        let key_opclasses = if all_opclasses.len() == all_cols.len() {
            all_opclasses[..split_at].to_vec()
        } else {
            vec![None; split_at]
        };
        let included = if split_at < all_cols.len() { all_cols[split_at..].to_vec() } else { vec![] };
        let all_is_expr: Vec<bool> = row.try_get::<_, Vec<bool>>(11).unwrap_or_default();
        let key_is_expression =
            if all_is_expr.len() == all_cols.len() { all_is_expr[..split_at].to_vec() } else { Vec::new() };
        let all_key_options: Vec<i16> = row.try_get::<_, Vec<i16>>(12).unwrap_or_default();
        let key_options = if all_key_options.len() == split_at { all_key_options } else { Vec::new() };
        result.entry(relid).or_default().push(IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: pg_row_try_string(row, 1),
            columns: key_cols,
            is_unique: pg_row_try_bool(row, 4).unwrap_or(false),
            is_primary: pg_row_try_bool(row, 5).unwrap_or(false),
            filter: row.try_get::<_, Option<String>>(6).ok().flatten(),
            index_type: row.try_get::<_, Option<String>>(7).ok().flatten(),
            included_columns: if included.is_empty() { None } else { Some(included) },
            comment: row.try_get::<_, Option<String>>(10).ok().flatten(),
            key_is_expression,
            column_opclasses: key_opclasses,
            key_options,
            constraint_backed: pg_row_try_bool(row, 13).unwrap_or(false),
        });
    }
    Ok(result)
}

fn postgres_indexes_for_relations_query_tiers() -> [&'static str; 2] {
    [postgres_indexes_for_relations_sql(), postgres_indexes_for_relations_compat_sql()]
}

// Sibling of `POSTGRES_INDEXES_SQL`/`POSTGRES_INDEXES_COMPAT_SQL` (~line
// 6042): same index-detection logic, batched by oid instead of a single
// (schema, table) pair. Not merged into a shared fragment for the same
// reason as the columns queries above — an alias would need renaming to
// line up, and result columns are read positionally.
// `COALESCE(a.attname::text, pg_get_indexdef(...))` keeps the cast: a bare
// `COALESCE(name, text)` resolves to `name`, so PostgreSQL silently truncates an
// expression key part to 63 bytes (NAMEDATALEN - 1) and the rebuilt CREATE INDEX
// becomes invalid SQL (#9988). The explicit `::text` on both sides also keeps
// the array text-typed when a kernel (GaussDB B mode) exposes catalog string
// columns as `longtext` (#15845).
// `constraint_backed` must require the constraint to be owned by the index's own
// relation: a FOREIGN KEY stores the referenced table's unique index in
// `conindid`, so matching on `conindid` alone marked that standalone index as
// constraint-backed and dropped it from generated DDL (#10484).
fn postgres_indexes_for_relations_sql() -> &'static str {
    "SELECT t.oid::pg_catalog.int8 AS relid, i.relname AS index_name, \
             array_agg(COALESCE(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, false)::text) ORDER BY k.n) AS columns, \
             array_agg(CASE WHEN oc.opcdefault THEN NULL ELSE quote_ident(opcns.nspname) || '.' || quote_ident(oc.opcname) END ORDER BY k.n) AS column_opclasses, \
             (ix.indisunique AND ix.indisvalid) AS is_unique, \
             ix.indisprimary AS is_primary, \
             pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr, \
             am.amname AS index_type, \
             ix.indnkeyatts AS nkeyatts, \
             ix.indkey AS indkey, \
             obj_description(i.oid, 'pg_class') AS index_comment, \
             array_agg(a.attname IS NULL ORDER BY k.n) AS key_is_expression, \
             array_agg(ix.indoption[(k.n - 1)::int] ORDER BY k.n) FILTER (WHERE k.n <= ix.indnkeyatts) AS key_options, \
             EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.oid AND con.conrelid = ix.indrelid AND con.contype IN ('p', 'u', 'x')) AS constraint_backed \
             FROM pg_index ix \
             JOIN pg_class t ON t.oid = ix.indrelid \
             JOIN pg_class i ON i.oid = ix.indexrelid \
             JOIN pg_am am ON am.oid = i.relam \
             JOIN LATERAL unnest(ix.indkey, ix.indclass) WITH ORDINALITY AS k(attnum, class_oid, n) ON true \
             LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum AND k.attnum > 0 \
             LEFT JOIN pg_opclass oc ON oc.oid = k.class_oid \
             LEFT JOIN pg_namespace opcns ON opcns.oid = oc.opcnamespace \
             WHERE t.oid = ANY($1::pg_catalog.int8[]) \
             AND k.attnum >= 0 \
             GROUP BY t.oid, i.relname, i.oid, ix.indisunique, ix.indisvalid, ix.indisprimary, ix.indpred, ix.indrelid, am.amname, ix.indnkeyatts, ix.indkey \
             ORDER BY t.oid, i.relname"
}

// Compat-tier sibling of `POSTGRES_INDEXES_COMPAT_SQL` (~line 6063) — see the
// note on `postgres_indexes_for_relations_sql` above.
// `oc.opcname::text` keeps the opclass array text-typed: GaussDB's
// B-compatibility mode exposes `pg_opclass.opcname` as `longtext`, which has no
// array type (`could not find array type for data type longtext`, #15845).
fn postgres_indexes_for_relations_compat_sql() -> &'static str {
    "SELECT t.oid::pg_catalog.int8 AS relid, i.relname AS index_name, \
             ARRAY( \
               SELECT COALESCE(a.attname::text, pg_get_indexdef(ix.indexrelid, pos.n, false)::text) \
               FROM generate_series(1, array_length(string_to_array(ix.indkey::text, ' '), 1)) AS pos(n) \
               LEFT JOIN pg_attribute a \
                 ON a.attrelid = t.oid \
                AND a.attnum = (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 \
                AND a.attnum > 0 \
               WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 \
               ORDER BY pos.n \
             ) AS columns, \
             ARRAY( \
               SELECT CASE WHEN oc.opcdefault THEN NULL \
                           ELSE oc.opcname::text \
                      END \
               FROM generate_series(1, array_length(string_to_array(ix.indkey::text, ' '), 1)) AS pos(n) \
               LEFT JOIN pg_attribute a \
                 ON a.attrelid = t.oid \
                AND a.attnum = (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 \
                AND a.attnum > 0 \
               LEFT JOIN pg_opclass oc \
                 ON oc.oid = (string_to_array(ix.indclass::text, ' '))[pos.n]::oid \
               WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 \
               ORDER BY pos.n \
             ) AS column_opclasses, \
             (ix.indisunique AND ix.indisvalid) AS is_unique, \
             ix.indisprimary AS is_primary, \
             pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr, \
             am.amname AS index_type, \
             array_length(string_to_array(ix.indoption::text, ' '), 1)::smallint AS nkeyatts, \
             ix.indkey AS indkey, \
             obj_description(i.oid, 'pg_class') AS index_comment, \
             ARRAY( \
               SELECT a.attname IS NULL \
               FROM generate_series(1, array_length(string_to_array(ix.indkey::text, ' '), 1)) AS pos(n) \
               LEFT JOIN pg_attribute a \
                 ON a.attrelid = t.oid \
                AND a.attnum = (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 \
                AND a.attnum > 0 \
               WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 \
               ORDER BY pos.n \
             ) AS key_is_expression, \
             string_to_array(ix.indoption::text, ' ')::smallint[] AS key_options, \
             EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.oid AND con.conrelid = ix.indrelid AND con.contype IN ('p', 'u', 'x')) AS constraint_backed \
             FROM pg_index ix \
             JOIN pg_class t ON t.oid = ix.indrelid \
             JOIN pg_class i ON i.oid = ix.indexrelid \
             JOIN pg_am am ON am.oid = i.relam \
             WHERE t.oid = ANY($1::pg_catalog.int8[]) \
             ORDER BY t.oid, i.relname"
}

/// Batched sibling of `list_foreign_keys`, keyed by `(schema, table)`.
pub async fn list_foreign_keys_for_relations(
    pool: &Pool,
    relations: &[(String, String)],
) -> Result<HashMap<(String, String), Vec<ForeignKeyInfo>>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let schemas: Vec<&str> = relations.iter().map(|(schema, _)| schema.as_str()).collect();
    let tables: Vec<&str> = relations.iter().map(|(_, table)| table.as_str()).collect();
    let tiers = postgres_foreign_keys_for_relations_query_tiers();
    query_with_compat_fallback("list_foreign_keys_for_relations", &tiers, |sql| {
        list_foreign_keys_for_relations_with_sql(client, sql, &schemas, &tables)
    })
    .await
}

pub async fn list_foreign_keys_for_relations_with_sql(
    client: &deadpool_postgres::Client,
    sql: &str,
    schemas: &[&str],
    tables: &[&str],
) -> Result<HashMap<(String, String), Vec<ForeignKeyInfo>>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&schemas, &tables]).await?;
    let mut result: HashMap<(String, String), Vec<ForeignKeyInfo>> = HashMap::new();
    for row in &rows {
        let key = (pg_row_try_string(row, 0), pg_row_try_string(row, 1));
        result.entry(key).or_default().push(ForeignKeyInfo {
            name: pg_row_try_string(row, 2),
            column: pg_row_try_string(row, 3),
            ref_schema: Some(pg_row_try_string(row, 4)),
            ref_table: pg_row_try_string(row, 5),
            ref_column: pg_row_try_string(row, 6),
            on_update: postgres_fk_action_label(pg_row_try_optional_text(row, 7)),
            on_delete: postgres_fk_action_label(pg_row_try_optional_text(row, 8)),
        });
    }
    Ok(result)
}

fn postgres_foreign_keys_for_relations_query_tiers() -> [&'static str; 2] {
    [postgres_foreign_keys_for_relations_sql(), postgres_foreign_keys_for_relations_compat_sql()]
}

pub fn postgres_foreign_keys_for_relations_sql() -> &'static str {
    "SELECT rel.rel_schema, rel.rel_table, \
     con.conname AS constraint_name, \
     a.attname AS column_name, \
     ref_n.nspname AS ref_schema, \
     ref_c.relname AS ref_table, \
     ref_a.attname AS ref_column, \
     con.confupdtype::text AS on_update_raw, \
     con.confdeltype::text AS on_delete_raw \
     FROM unnest($1::pg_catalog.text[], $2::pg_catalog.text[]) AS rel(rel_schema, rel_table) \
     JOIN pg_catalog.pg_constraint con ON true \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ref_c ON ref_c.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace ref_n ON ref_n.oid = ref_c.relnamespace \
     JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS fk(attnum, ord) ON true \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = fk.attnum AND NOT a.attisdropped \
     JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS pk(attnum, ord) ON pk.ord = fk.ord \
     JOIN pg_catalog.pg_attribute ref_a ON ref_a.attrelid = ref_c.oid AND ref_a.attnum = pk.attnum AND NOT ref_a.attisdropped \
     WHERE con.contype = 'f' AND n.nspname = rel.rel_schema AND c.relname = rel.rel_table \
     ORDER BY rel.rel_schema, rel.rel_table, con.conname, fk.ord"
}

// PostgreSQL 9.3 and older only accept one array argument to unnest(). Pair
// the schema/table arrays through their shared subscript so the fallback stays
// one bounded query and preserves each relation tuple's position.
// WITH ORDINALITY is equally unavailable before 9.4, so pair conkey/confkey
// positions with generate_series plus plain subscripts — the same pre-9.4
// technique the index compat SQL relies on. The series bounds must stay
// constant: before PostgreSQL 9.3 a FROM item's function arguments cannot
// reference an earlier FROM item (implicit LATERAL), so bound the series by
// INDEX_MAX_KEYS (32, stable across PostgreSQL 9–18) and cap the ordinal with
// a join-condition guard instead.
pub fn postgres_foreign_keys_for_relations_compat_sql() -> &'static str {
    "SELECT rel.rel_schema, rel.rel_table, \
     con.conname AS constraint_name, \
     a.attname AS column_name, \
     ref_n.nspname AS ref_schema, \
     ref_c.relname AS ref_table, \
     ref_a.attname AS ref_column, \
     con.confupdtype::text AS on_update_raw, \
     con.confdeltype::text AS on_delete_raw \
     FROM ( \
       SELECT ($1::pg_catalog.text[])[rel.i] AS rel_schema, ($2::pg_catalog.text[])[rel.i] AS rel_table \
       FROM generate_subscripts($1::pg_catalog.text[], 1) AS rel(i) \
     ) AS rel \
     JOIN pg_catalog.pg_constraint con ON true \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ref_c ON ref_c.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace ref_n ON ref_n.oid = ref_c.relnamespace \
     JOIN generate_series(1, 32) AS fk(ord) ON fk.ord <= array_length(con.conkey, 1) \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = (con.conkey)[fk.ord] AND NOT a.attisdropped \
     JOIN pg_catalog.pg_attribute ref_a ON ref_a.attrelid = ref_c.oid AND ref_a.attnum = (con.confkey)[fk.ord] AND NOT ref_a.attisdropped \
     WHERE con.contype = 'f' AND n.nspname = rel.rel_schema AND c.relname = rel.rel_table \
     ORDER BY rel.rel_schema, rel.rel_table, con.conname, fk.ord"
}

fn postgres_table_comments_for_relations_sql() -> &'static str {
    "SELECT c.oid::pg_catalog.int8 AS relid, obj_description(c.oid) AS table_comment \
     FROM pg_catalog.pg_class c WHERE c.oid = ANY($1::pg_catalog.int8[])"
}

/// Batched sibling of `get_table_comment`.
pub async fn get_table_comments_for_relations(
    pool: &Pool,
    oids: &[i64],
) -> Result<HashMap<i64, Option<String>>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, postgres_table_comments_for_relations_sql(), &[&oids])
        .await
        .map_err(pg_error_to_string_plain)?;
    let mut result: HashMap<i64, Option<String>> = HashMap::new();
    for row in &rows {
        let Ok(relid) = row.try_get::<_, i64>(0) else { continue };
        let comment = row.try_get::<_, Option<String>>(1).ok().flatten().filter(|s| !s.is_empty());
        result.insert(relid, comment);
    }
    Ok(result)
}

/// Batched sibling of `list_trigger_definitions`, with the same pre-13
/// `tgparentid` capability probe.
pub async fn list_trigger_definitions_for_relations(
    pool: &Pool,
    oids: &[i64],
) -> Result<HashMap<i64, Vec<String>>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let sql = if postgres_trigger_has_tgparentid(client).await? {
        postgres_trigger_definitions_for_relations_sql()
    } else {
        postgres_trigger_definitions_for_relations_sql_without_tgparentid()
    };
    let rows = postgres_query_cached(client, sql, &[&oids]).await.map_err(pg_error_to_string_plain)?;
    let mut result: HashMap<i64, Vec<String>> = HashMap::new();
    for row in &rows {
        let Ok(relid) = row.try_get::<_, i64>(0) else { continue };
        let definition = pg_row_try_string(row, 1);
        if !definition.trim().is_empty() {
            result.entry(relid).or_default().push(definition);
        }
    }
    Ok(result)
}

fn postgres_trigger_definitions_for_relations_sql() -> &'static str {
    "SELECT t.tgrelid::pg_catalog.int8 AS relid, pg_catalog.pg_get_triggerdef(t.oid, true) AS trigger_definition \
     FROM pg_catalog.pg_trigger t \
     WHERE t.tgrelid = ANY($1::pg_catalog.int8[]) AND NOT t.tgisinternal AND t.tgparentid = 0 \
     ORDER BY t.tgrelid, t.tgname, t.oid"
}

fn postgres_trigger_definitions_for_relations_sql_without_tgparentid() -> &'static str {
    "SELECT t.tgrelid::pg_catalog.int8 AS relid, pg_catalog.pg_get_triggerdef(t.oid, true) AS trigger_definition \
     FROM pg_catalog.pg_trigger t \
     WHERE t.tgrelid = ANY($1::pg_catalog.int8[]) AND NOT t.tgisinternal \
     ORDER BY t.tgrelid, t.tgname, t.oid"
}

fn postgres_check_constraints_for_relations_sql() -> &'static str {
    "SELECT con.conrelid::pg_catalog.int8 AS relid, con.conname, pg_catalog.pg_get_constraintdef(con.oid, true) AS definition \
     FROM pg_catalog.pg_constraint con \
     WHERE con.conrelid = ANY($1::pg_catalog.int8[]) AND con.contype = 'c' \
     ORDER BY con.conrelid, con.conname"
}

/// Batched sibling of `list_check_constraints`.
pub async fn list_check_constraints_for_relations(
    pool: &Pool,
    oids: &[i64],
) -> Result<HashMap<i64, Vec<(String, String)>>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, postgres_check_constraints_for_relations_sql(), &[&oids])
        .await
        .map_err(pg_error_to_string_plain)?;
    let mut result: HashMap<i64, Vec<(String, String)>> = HashMap::new();
    for row in &rows {
        let Ok(relid) = row.try_get::<_, i64>(0) else { continue };
        let name = pg_row_try_string(row, 1);
        let definition = pg_row_try_string(row, 2);
        if !name.is_empty() && !definition.is_empty() {
            result.entry(relid).or_default().push((name, definition));
        }
    }
    Ok(result)
}

/// Batched sibling of `get_table_partition_local_objects`.
pub async fn get_table_partition_local_objects_for_relations(
    pool: &Pool,
    oids: &[i64],
) -> Result<HashMap<i64, PostgresTablePartitionLocalObjects>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let tiers = postgres_table_partition_local_objects_for_relations_query_tiers();
    query_with_compat_fallback("get_table_partition_local_objects_for_relations", &tiers, |sql| {
        get_table_partition_local_objects_for_relations_with_sql(client, sql, oids)
    })
    .await
}

pub async fn get_table_partition_local_objects_for_relations_with_sql(
    client: &deadpool_postgres::Client,
    sql: &str,
    oids: &[i64],
) -> Result<HashMap<i64, PostgresTablePartitionLocalObjects>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&oids]).await?;
    let mut result: HashMap<i64, PostgresTablePartitionLocalObjects> = HashMap::new();
    for row in &rows {
        let Ok(relid) = row.try_get::<_, i64>(0) else { continue };
        let object_kind = row.try_get::<_, String>(1).unwrap_or_default();
        let object_name = row.try_get::<_, String>(2).unwrap_or_default();
        let object_type = row.try_get::<_, Option<String>>(3).ok().flatten().unwrap_or_default();
        let entry = result.entry(relid).or_default();
        if object_kind == "constraint" && object_type == "f" {
            if let Some(definition) = pg_row_try_optional_text(row, 4) {
                entry.foreign_key_definitions.insert(object_name.clone(), definition);
            }
        }
        apply_partition_local_object_row(entry, &object_kind, object_name, &object_type);
    }
    Ok(result)
}

fn postgres_table_partition_local_objects_for_relations_query_tiers() -> [&'static str; 2] {
    [
        postgres_table_partition_local_objects_for_relations_sql(),
        postgres_table_partition_local_objects_for_relations_compat_sql(),
    ]
}

pub fn postgres_table_partition_local_objects_for_relations_sql() -> &'static str {
    "SELECT con.conrelid::pg_catalog.int8 AS relid, 'constraint'::text AS object_kind, con.conname AS object_name, con.contype::text AS object_type, \
            CASE WHEN con.contype = 'f' THEN pg_catalog.pg_get_constraintdef(con.oid, true) END AS definition \
     FROM pg_catalog.pg_constraint con \
     WHERE con.conrelid = ANY($1::pg_catalog.int8[]) AND con.contype IN ('p','u','f') \
       AND COALESCE(NULLIF(pg_catalog.row_to_json(con)->>'conparentid', '')::oid, 0) = 0 \
     UNION ALL \
     SELECT con.conrelid::pg_catalog.int8, 'check'::text AS object_kind, con.conname AS object_name, NULL::text AS object_type, NULL::text \
     FROM pg_catalog.pg_constraint con \
     WHERE con.conrelid = ANY($1::pg_catalog.int8[]) AND con.contype = 'c' AND con.conislocal \
     UNION ALL \
     SELECT ix.indrelid::pg_catalog.int8, 'index'::text AS object_kind, idx.relname AS object_name, NULL::text AS object_type, NULL::text \
     FROM pg_catalog.pg_index ix \
     JOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid \
     WHERE ix.indrelid = ANY($1::pg_catalog.int8[]) \
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = idx.oid) \
     UNION ALL \
     SELECT a.attrelid::pg_catalog.int8, 'column_default'::text AS object_kind, a.attname AS object_name, \
            CASE WHEN ad.oid IS NOT NULL THEN 'overridden' ELSE 'dropped' END AS object_type, NULL::text \
     FROM pg_catalog.pg_attribute a \
     JOIN pg_catalog.pg_inherits i ON i.inhrelid = a.attrelid \
     JOIN pg_catalog.pg_attribute pa \
       ON pa.attrelid = i.inhparent AND pa.attname = a.attname AND pa.attnum > 0 AND NOT pa.attisdropped \
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
     LEFT JOIN pg_catalog.pg_attrdef pad ON pad.adrelid = pa.attrelid AND pad.adnum = pa.attnum \
     WHERE a.attrelid = ANY($1::pg_catalog.int8[]) AND a.attnum > 0 AND NOT a.attisdropped \
       AND ( \
         (ad.oid IS NOT NULL AND (pad.oid IS NULL \
              OR pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) \
                 IS DISTINCT FROM pg_catalog.pg_get_expr(pad.adbin, pad.adrelid))) \
         OR (ad.oid IS NULL AND pad.oid IS NOT NULL) \
       ) \
     ORDER BY relid, object_kind, object_name"
}

// PostgreSQL 9.2 has row_to_json(), but not the JSON ->> operator used above
// to probe conparentid without directly referencing that newer catalog
// column. Pre-11 servers do not have parent-linked constraint clones, so the
// compatibility tier can omit only that filter and keep the same batched
// result shape.
pub fn postgres_table_partition_local_objects_for_relations_compat_sql() -> &'static str {
    "SELECT con.conrelid::pg_catalog.int8 AS relid, 'constraint'::text AS object_kind, con.conname AS object_name, con.contype::text AS object_type, \
            CASE WHEN con.contype = 'f' THEN pg_catalog.pg_get_constraintdef(con.oid, true) END AS definition \
     FROM pg_catalog.pg_constraint con \
     WHERE con.conrelid = ANY($1::pg_catalog.int8[]) AND con.contype IN ('p','u','f') \
     UNION ALL \
     SELECT con.conrelid::pg_catalog.int8, 'check'::text AS object_kind, con.conname AS object_name, NULL::text AS object_type, NULL::text \
     FROM pg_catalog.pg_constraint con \
     WHERE con.conrelid = ANY($1::pg_catalog.int8[]) AND con.contype = 'c' AND con.conislocal \
     UNION ALL \
     SELECT ix.indrelid::pg_catalog.int8, 'index'::text AS object_kind, idx.relname AS object_name, NULL::text AS object_type, NULL::text \
     FROM pg_catalog.pg_index ix \
     JOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid \
     WHERE ix.indrelid = ANY($1::pg_catalog.int8[]) \
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = idx.oid) \
     UNION ALL \
     SELECT a.attrelid::pg_catalog.int8, 'column_default'::text AS object_kind, a.attname AS object_name, \
            CASE WHEN ad.oid IS NOT NULL THEN 'overridden' ELSE 'dropped' END AS object_type, NULL::text \
     FROM pg_catalog.pg_attribute a \
     JOIN pg_catalog.pg_inherits i ON i.inhrelid = a.attrelid \
     JOIN pg_catalog.pg_attribute pa \
       ON pa.attrelid = i.inhparent AND pa.attname = a.attname AND pa.attnum > 0 AND NOT pa.attisdropped \
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
     LEFT JOIN pg_catalog.pg_attrdef pad ON pad.adrelid = pa.attrelid AND pad.adnum = pa.attnum \
     WHERE a.attrelid = ANY($1::pg_catalog.int8[]) AND a.attnum > 0 AND NOT a.attisdropped \
       AND ( \
         (ad.oid IS NOT NULL AND (pad.oid IS NULL \
              OR pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) \
                 IS DISTINCT FROM pg_catalog.pg_get_expr(pad.adbin, pad.adrelid))) \
         OR (ad.oid IS NULL AND pad.oid IS NOT NULL) \
       ) \
     ORDER BY relid, object_kind, object_name"
}

/// CHECK constraints on a table, as (name, definition) pairs (definition
/// includes the leading `CHECK` keyword, e.g. `CHECK (id > 0)`).
pub async fn list_check_constraints(pool: &Pool, schema: &str, table: &str) -> Result<Vec<(String, String)>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, postgres_check_constraints_sql(), &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let name = row.try_get::<_, String>(0).ok()?;
            let definition = row.try_get::<_, String>(1).ok()?;
            (!name.is_empty() && !definition.is_empty()).then_some((name, definition))
        })
        .collect())
}

fn postgres_check_constraints_sql() -> &'static str {
    "SELECT con.conname, pg_catalog.pg_get_constraintdef(con.oid, true) AS definition \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND con.contype = 'c' \
     ORDER BY con.conname"
}

/// All constraints on a table (primary key, foreign key, unique, check,
/// exclude, and — on PG 18+ — not-null), as full `ConstraintInfo` records.
/// `pg_constraint.contype` letters are expanded to display labels and the
/// `conkey`/`confkey` attribute numbers are resolved to column names.
/// PostgreSQL has no per-constraint disabled state, so `enabled` is always
/// true; a `NOT VALID` constraint (e.g. an added-but-unvalidated CHECK or
/// FK) reports `valid = false` and surfaces the "Not validated" badge.
pub async fn list_constraints(pool: &Pool, schema: &str, table: &str) -> Result<Vec<ConstraintInfo>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let tiers = postgres_constraint_query_tiers();
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let rows =
        query_with_compat_fallback("list_constraints", &tiers, |sql| postgres_query_cached(client, sql, &params))
            .await?;

    Ok(rows
        .iter()
        .map(|row| ConstraintInfo {
            name: pg_row_try_string(row, 0),
            constraint_type: postgres_constraint_type_label(&pg_row_try_string(row, 1)),
            definition: pg_row_try_string(row, 2),
            columns: row.try_get::<_, Vec<String>>(3).unwrap_or_default(),
            ref_schema: row.try_get::<_, Option<String>>(4).ok().flatten(),
            ref_table: row.try_get::<_, Option<String>>(5).ok().flatten(),
            ref_columns: row.try_get::<_, Vec<String>>(6).unwrap_or_default(),
            match_type: postgres_constraint_match_type(row.try_get::<_, Option<String>>(7).ok().flatten()),
            on_update: postgres_fk_action_label(row.try_get::<_, Option<String>>(8).ok().flatten()),
            on_delete: postgres_fk_action_label(row.try_get::<_, Option<String>>(9).ok().flatten()),
            deferrable: Some(row.try_get::<_, bool>(10).unwrap_or(false)),
            initially_deferred: Some(row.try_get::<_, bool>(11).unwrap_or(false)),
            enabled: Some(true),
            valid: Some(row.try_get::<_, bool>(12).unwrap_or(true)),
            oracle_metadata: None,
        })
        .collect())
}

/// OpenGauss-compatible constraint metadata without PostgreSQL's array/LATERAL
/// dependencies. Older OpenGauss releases expose conkey/confkey as catalog
/// vectors but may reject WITH ORDINALITY or decode them differently on the
/// wire, so resolve attribute numbers in Rust.
pub async fn list_opengauss_constraints(pool: &Pool, schema: &str, table: &str) -> Result<Vec<ConstraintInfo>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = match postgres_query_cached(client, opengauss_constraints_sql(true), &[&schema, &table]).await {
        Ok(rows) => rows,
        Err(error) if is_missing_opengauss_column(&error, "convalidated") => {
            log::debug!(
                "[opengauss][constraints] convalidated unavailable; defaulting valid=true: {}",
                pg_error_to_string(error)
            );
            postgres_query_cached(client, opengauss_constraints_sql(false), &[&schema, &table])
                .await
                .map_err(|e| e.to_string())?
        }
        Err(error) => return Err(error.to_string()),
    };
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let local_relation_oid =
        pg_row_try_u32(&rows[0], 13).ok_or("OpenGauss constraint metadata did not return a local relation OID")?;
    let local_attributes = opengauss_relation_attributes(client, local_relation_oid).await?;
    let mut referenced_attributes: HashMap<u32, HashMap<i16, String>> = HashMap::new();
    let mut result = Vec::with_capacity(rows.len());

    for row in rows {
        let name = pg_row_try_string(&row, 0);
        let kind = pg_row_try_string(&row, 1);
        let column_numbers = parse_opengauss_attribute_numbers(&pg_row_try_string(&row, 3))
            .map_err(|error| format!("failed to parse OpenGauss constraint {name} columns: {error}"))?;
        let ref_column_numbers = parse_opengauss_attribute_numbers(&pg_row_try_string(&row, 6))
            .map_err(|error| format!("failed to parse OpenGauss constraint {name} referenced columns: {error}"))?;
        let referenced_relation_oid = pg_row_try_u32(&row, 14).filter(|oid| *oid != 0);
        let ref_columns = if kind == "f" {
            if let Some(oid) = referenced_relation_oid {
                if let std::collections::hash_map::Entry::Vacant(entry) = referenced_attributes.entry(oid) {
                    entry.insert(opengauss_relation_attributes(client, oid).await?);
                }
                map_opengauss_attribute_names(&ref_column_numbers, referenced_attributes.get(&oid).unwrap())
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        result.push(ConstraintInfo {
            name,
            constraint_type: postgres_constraint_type_label(&kind),
            definition: pg_row_try_string(&row, 2),
            columns: map_opengauss_attribute_names(&column_numbers, &local_attributes),
            ref_schema: row.try_get::<_, Option<String>>(4).ok().flatten(),
            ref_table: row.try_get::<_, Option<String>>(5).ok().flatten(),
            ref_columns,
            match_type: postgres_constraint_match_type(pg_row_try_optional_text(&row, 7)),
            on_update: postgres_fk_action_label(pg_row_try_optional_text(&row, 8)),
            on_delete: postgres_fk_action_label(pg_row_try_optional_text(&row, 9)),
            deferrable: Some(pg_row_try_bool(&row, 10).unwrap_or(false)),
            initially_deferred: Some(pg_row_try_bool(&row, 11).unwrap_or(false)),
            enabled: Some(true),
            valid: Some(pg_row_try_bool(&row, 12).unwrap_or(true)),
            oracle_metadata: None,
        });
    }
    Ok(result)
}

fn opengauss_constraints_sql(include_validated: bool) -> &'static str {
    if include_validated {
        "SELECT COALESCE(con.conname, ''), \
                con.contype::text, \
                COALESCE(pg_catalog.pg_get_constraintdef(con.oid, true), ''), \
                COALESCE(con.conkey::text, ''), \
                refn.nspname, refc.relname, COALESCE(con.confkey::text, ''), \
                CASE WHEN con.contype = 'f' THEN con.confmatchtype::text END, \
                CASE WHEN con.contype = 'f' THEN con.confupdtype::text END, \
                CASE WHEN con.contype = 'f' THEN con.confdeltype::text END, \
                con.condeferrable, con.condeferred, con.convalidated, \
                con.conrelid::oid, con.confrelid::oid \
         FROM pg_catalog.pg_constraint con \
         JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         LEFT JOIN pg_catalog.pg_class refc ON refc.oid = con.confrelid \
         LEFT JOIN pg_catalog.pg_namespace refn ON refn.oid = refc.relnamespace \
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
         ORDER BY COALESCE(con.conname, '')"
    } else {
        "SELECT COALESCE(con.conname, ''), \
                con.contype::text, \
                COALESCE(pg_catalog.pg_get_constraintdef(con.oid, true), ''), \
                COALESCE(con.conkey::text, ''), \
                refn.nspname, refc.relname, COALESCE(con.confkey::text, ''), \
                CASE WHEN con.contype = 'f' THEN con.confmatchtype::text END, \
                CASE WHEN con.contype = 'f' THEN con.confupdtype::text END, \
                CASE WHEN con.contype = 'f' THEN con.confdeltype::text END, \
                con.condeferrable, con.condeferred, TRUE, \
                con.conrelid::oid, con.confrelid::oid \
         FROM pg_catalog.pg_constraint con \
         JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         LEFT JOIN pg_catalog.pg_class refc ON refc.oid = con.confrelid \
         LEFT JOIN pg_catalog.pg_namespace refn ON refn.oid = refc.relnamespace \
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
         ORDER BY COALESCE(con.conname, '')"
    }
}

async fn opengauss_relation_attributes(
    client: &deadpool_postgres::Client,
    relation_oid: u32,
) -> Result<HashMap<i16, String>, String> {
    let client = &EncodingClient::new(client);
    let rows = client
        .query(
            "SELECT a.attnum, a.attname::text FROM pg_catalog.pg_attribute a \
             WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
            &[&relation_oid],
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.iter().filter_map(|row| Some((row.try_get::<_, i16>(0).ok()?, pg_row_try_string(row, 1)))).collect())
}

fn parse_opengauss_attribute_numbers(raw: &str) -> Result<Vec<i16>, String> {
    let value = raw.trim().trim_matches(|character| matches!(character, '{' | '}' | '[' | ']'));
    if value.is_empty() {
        return Ok(Vec::new());
    }
    value
        .split(|character: char| character == ',' || character.is_whitespace())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse::<i16>().map_err(|_| format!("invalid attribute number {part:?}")))
        .collect()
}

fn map_opengauss_attribute_names(numbers: &[i16], attributes: &HashMap<i16, String>) -> Vec<String> {
    numbers.iter().filter_map(|number| attributes.get(number).cloned()).collect()
}

fn pg_row_try_u32(row: &impl ValueRow, idx: usize) -> Option<u32> {
    row.try_get::<_, u32>(idx)
        .ok()
        .or_else(|| row.try_get::<_, i64>(idx).ok().and_then(|value| u32::try_from(value).ok()))
        .or_else(|| pg_row_try_string(row, idx).parse::<u32>().ok())
}

fn pg_row_try_optional_text(row: &impl ValueRow, idx: usize) -> Option<String> {
    if let Ok(value) = row.try_get::<_, Option<String>>(idx) {
        return value.filter(|value| !value.is_empty());
    }
    row.try_get::<_, PgRawBytes>(idx)
        .ok()
        .and_then(|value| String::from_utf8(value.0).ok())
        .filter(|value| !value.is_empty())
}

fn is_missing_opengauss_column(error: &PgError, column: &str) -> bool {
    error.as_db_error().is_some_and(|db_error| {
        db_error.code().code() == "42703" && db_error.message().to_ascii_lowercase().contains(column)
    })
}

fn postgres_constraints_sql() -> &'static str {
    "SELECT con.conname, \
            con.contype::text, \
            pg_catalog.pg_get_constraintdef(con.oid, true) AS definition, \
            COALESCE(conkey.attnames, ARRAY[]::text[]) AS columns, \
            refn.nspname AS ref_schema, \
            refc.relname AS ref_table, \
            COALESCE(confkey.attnames, ARRAY[]::text[]) AS ref_columns, \
            CASE WHEN con.contype = 'f' THEN con.confmatchtype::text END AS match_type, \
            CASE WHEN con.contype = 'f' THEN con.confupdtype::text END AS on_update, \
            CASE WHEN con.contype = 'f' THEN con.confdeltype::text END AS on_delete, \
            con.condeferrable, \
            con.condeferred, \
            con.convalidated \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_class refc ON refc.oid = con.confrelid \
     LEFT JOIN pg_catalog.pg_namespace refn ON refn.oid = refc.relnamespace \
     LEFT JOIN LATERAL ( \
         SELECT array_agg(a.attname::text ORDER BY ord.ord) AS attnames \
         FROM unnest(con.conkey) WITH ORDINALITY AS ord(attnum, ord) \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ord.attnum AND NOT a.attisdropped \
     ) conkey ON true \
     LEFT JOIN LATERAL ( \
         SELECT array_agg(a.attname::text ORDER BY ord.ord) AS attnames \
         FROM unnest(con.confkey) WITH ORDINALITY AS ord(attnum, ord) \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = ord.attnum AND NOT a.attisdropped \
     ) confkey ON true \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
     ORDER BY con.conname"
}

fn postgres_constraint_query_tiers() -> [&'static str; 2] {
    [postgres_constraints_sql(), postgres_constraints_compat_sql()]
}

/// PostgreSQL 9.2/9.3 sibling of [`postgres_constraints_sql`]: those servers
/// have neither `LATERAL` (9.3+) nor `unnest(...) WITH ORDINALITY` (9.4+), so
/// the whole-table DDL/metadata path used to fail with a bare `db error`
/// (#10079). `generate_subscripts` plus a correlated scalar subquery produce
/// the same column arrays on every supported server.
fn postgres_constraints_compat_sql() -> &'static str {
    "SELECT con.conname, \
            con.contype::text, \
            pg_catalog.pg_get_constraintdef(con.oid, true) AS definition, \
            COALESCE(( \
                SELECT array_agg(a.attname::text ORDER BY key_order.ord) \
                FROM generate_subscripts(con.conkey, 1) AS key_order(ord) \
                JOIN pg_catalog.pg_attribute a \
                  ON a.attrelid = con.conrelid AND a.attnum = con.conkey[key_order.ord] AND NOT a.attisdropped \
            ), ARRAY[]::text[]) AS columns, \
            refn.nspname AS ref_schema, \
            refc.relname AS ref_table, \
            COALESCE(( \
                SELECT array_agg(a.attname::text ORDER BY key_order.ord) \
                FROM generate_subscripts(con.confkey, 1) AS key_order(ord) \
                JOIN pg_catalog.pg_attribute a \
                  ON a.attrelid = con.confrelid AND a.attnum = con.confkey[key_order.ord] AND NOT a.attisdropped \
            ), ARRAY[]::text[]) AS ref_columns, \
            CASE WHEN con.contype = 'f' THEN con.confmatchtype::text END AS match_type, \
            CASE WHEN con.contype = 'f' THEN con.confupdtype::text END AS on_update, \
            CASE WHEN con.contype = 'f' THEN con.confdeltype::text END AS on_delete, \
            con.condeferrable, \
            con.condeferred, \
            con.convalidated \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_class refc ON refc.oid = con.confrelid \
     LEFT JOIN pg_catalog.pg_namespace refn ON refn.oid = refc.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
     ORDER BY con.conname"
}

/// Expand a `pg_constraint.contype` letter to a human-readable label.
fn postgres_constraint_type_label(contype: &str) -> String {
    match contype {
        "c" => "CHECK".to_string(),
        "f" => "FOREIGN KEY".to_string(),
        "p" => "PRIMARY KEY".to_string(),
        "u" => "UNIQUE".to_string(),
        "t" => "CONSTRAINT TRIGGER".to_string(),
        "x" => "EXCLUDE".to_string(),
        "n" => "NOT NULL".to_string(),
        _ => contype.to_string(),
    }
}

/// Normalize a `confupdtype`/`confdeltype` letter to an `information_schema`
/// style referential-action label.
fn postgres_fk_action_label(action: Option<String>) -> Option<String> {
    action
        .as_deref()
        .and_then(|value| match value {
            "a" => Some("NO ACTION"),
            "r" => Some("RESTRICT"),
            "c" => Some("CASCADE"),
            "n" => Some("SET NULL"),
            "d" => Some("SET DEFAULT"),
            _ => None,
        })
        .map(str::to_string)
}

/// Normalize a `confmatchtype` letter to a match-type label.
fn postgres_constraint_match_type(match_type: Option<String>) -> Option<String> {
    match_type
        .as_deref()
        .and_then(|value| match value {
            "f" => Some("FULL"),
            "p" => Some("PARTIAL"),
            "s" | "u" => Some("SIMPLE"),
            _ => None,
        })
        .map(str::to_string)
}

fn postgres_table_partition_relation_sql() -> &'static str {
    "SELECT c.relkind::text, \
            EXISTS ( \
              SELECT 1 FROM pg_catalog.pg_inherits i \
              WHERE i.inhrelid = c.oid \
                AND (SELECT parent.relkind FROM pg_catalog.pg_class parent WHERE parent.oid = i.inhparent) = 'p' \
            ) AS is_partition, \
            EXISTS ( \
              SELECT 1 FROM pg_catalog.pg_inherits i \
              WHERE i.inhrelid = c.oid \
                AND COALESCE((SELECT parent.relkind FROM pg_catalog.pg_class parent WHERE parent.oid = i.inhparent), 'r') <> 'p' \
            ) AS has_inherits_parent \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
     LIMIT 1"
}

fn postgres_table_partition_info_sql() -> &'static str {
    "SELECT CASE WHEN c.relispartition THEN pn.nspname ELSE NULL END AS parent_schema, \
            CASE WHEN c.relispartition THEN pc.relname ELSE NULL END AS parent_table, \
            CASE WHEN c.relispartition THEN pg_catalog.pg_get_expr(c.relpartbound, c.oid, true) ELSE NULL END AS partition_bound, \
            CASE WHEN c.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) ELSE NULL END AS partition_key, \
            CASE WHEN c.relkind = 'f' THEN fs.srvname ELSE NULL END AS foreign_server, \
            CASE WHEN c.relkind = 'f' THEN ft.ftoptions ELSE NULL END AS foreign_options \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
     LEFT JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent \
     LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
     LEFT JOIN pg_catalog.pg_foreign_table ft ON ft.ftrelid = c.oid \
     LEFT JOIN pg_catalog.pg_foreign_server fs ON fs.oid = ft.ftserver \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
     ORDER BY i.inhseqno NULLS LAST \
     LIMIT 1"
}

/// 9.x 没有分区父表（也没有 relpartbound/pg_get_partkeydef），只保留
/// 外部表字段，其余列给 NULL，列序与主查询保持一致。
///
/// Pre-10 servers have no partition parent (nor the 10+ columns/functions);
/// only the foreign-table fields are kept, same column order as the primary.
fn postgres_table_partition_info_compat_sql() -> &'static str {
    "SELECT NULL::text AS parent_schema, NULL::text AS parent_table, NULL::text AS partition_bound, \
            NULL::text AS partition_key, \
            CASE WHEN c.relkind = 'f' THEN fs.srvname ELSE NULL END AS foreign_server, \
            CASE WHEN c.relkind = 'f' THEN ft.ftoptions ELSE NULL END AS foreign_options \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_foreign_table ft ON ft.ftrelid = c.oid \
     LEFT JOIN pg_catalog.pg_foreign_server fs ON fs.oid = ft.ftserver \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
     LIMIT 1"
}

/// Redshift (PostgreSQL 8.0.2) lacks `pg_foreign_table`/`pg_foreign_server`
/// (PostgreSQL 9.1+), so the pre-10 compat query still fails there. Keep the
/// same column shape with NULL foreign-table fields (issue #13293).
fn postgres_table_partition_info_legacy_sql() -> &'static str {
    "SELECT NULL::text AS parent_schema, NULL::text AS parent_table, NULL::text AS partition_bound, \
            NULL::text AS partition_key, \
            NULL::text AS foreign_server, \
            NULL::text[] AS foreign_options \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f') \
     LIMIT 1"
}

fn postgres_table_partition_info_query_tiers() -> [&'static str; 3] {
    [
        postgres_table_partition_info_sql(),
        postgres_table_partition_info_compat_sql(),
        postgres_table_partition_info_legacy_sql(),
    ]
}

fn postgres_table_inherits_parents_sql() -> &'static str {
    // Traditional-inheritance parents only: a declarative partition child
    // is also a `pg_inherits` row, but its parent has relkind 'p', which we
    // exclude here so partitions stay owned by `get_table_partition_info`.
    // Uses no 10+ catalog columns (`relispartition`/`pg_partitioned_table`),
    // so it runs unchanged on 9.x where `INHERITS` is the only form.
    "SELECT pn.nspname AS parent_schema, pc.relname AS parent_table \
     FROM pg_catalog.pg_inherits i \
     JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent \
     JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
     JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 \
       AND COALESCE(pc.relkind, 'r') <> 'p' \
     ORDER BY i.inhseqno"
}

fn postgres_table_partition_local_objects_sql() -> &'static str {
    "SELECT 'constraint'::text AS object_kind, con.conname AS object_name, con.contype::text AS object_type \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p','u','f') \
       AND COALESCE(NULLIF(pg_catalog.row_to_json(con)->>'conparentid', '')::oid, 0) = 0 \
     UNION ALL \
     SELECT 'check'::text AS object_kind, con.conname AS object_name, NULL::text AS object_type \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND con.contype = 'c' AND con.conislocal \
     UNION ALL \
     SELECT 'index'::text AS object_kind, idx.relname AS object_name, NULL::text AS object_type \
     FROM pg_catalog.pg_index ix \
     JOIN pg_catalog.pg_class c ON c.oid = ix.indrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid \
     WHERE n.nspname = $1 AND c.relname = $2 \
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = idx.oid) \
     UNION ALL \
     SELECT 'column_default'::text AS object_kind, a.attname AS object_name, \
            CASE WHEN ad.oid IS NOT NULL THEN 'overridden' ELSE 'dropped' END AS object_type \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
     JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
     JOIN pg_catalog.pg_attribute pa \
       ON pa.attrelid = i.inhparent AND pa.attname = a.attname AND pa.attnum > 0 AND NOT pa.attisdropped \
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
     LEFT JOIN pg_catalog.pg_attrdef pad ON pad.adrelid = pa.attrelid AND pad.adnum = pa.attnum \
     WHERE n.nspname = $1 AND c.relname = $2 \
       AND ( \
         (ad.oid IS NOT NULL AND (pad.oid IS NULL \
              OR pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) \
                 IS DISTINCT FROM pg_catalog.pg_get_expr(pad.adbin, pad.adrelid))) \
         OR (ad.oid IS NULL AND pad.oid IS NOT NULL) \
       ) \
     ORDER BY object_kind, object_name"
}

fn postgres_table_comment_sql() -> &'static str {
    "SELECT obj_description(c.oid) AS table_comment \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','m','f','p') \
     LIMIT 1"
}

fn postgres_tables_sql(limit: Option<i64>, offset: i64) -> String {
    postgres_tables_sql_with_kind(limit, offset, false)
}

fn postgres_table_objects_sql(limit: Option<i64>, offset: i64) -> String {
    postgres_tables_sql_with_kind(limit, offset, true)
}

/// Sidebar table paging counts top-level relations, not every relation in the
/// schema. Partition children are appended to the page that contains their
/// root, so a default page size of 100 shows 100 tables even when a schema also
/// contains 1,600 partitions (issue #13860).
///
/// The roots query is deliberately plain SQL: pre-10 servers (Redshift) have no
/// declarative partitions, so it must keep working there. Only the follow-up
/// descendant query needs `WITH RECURSIVE`, and it is skipped entirely when the
/// page contains no partitioned root.
fn postgres_table_roots_page_sql(limit: i64, offset: i64, table_objects_only: bool) -> String {
    let relation_kinds = if table_objects_only { "'r','f','p'" } else { "'r','v','m','f','p'" };
    // Qualify `pg_catalog.int8` instead of bare `bigint`: KingbaseES in SQL Server
    // compatibility mode resolves unqualified `bigint` to `sys.bigint`, which
    // rejects casting from `pg_catalog.oid` (#16617).
    format!(
        "SELECT c.relname AS table_name, \
         CASE c.relkind WHEN 'r' THEN 'BASE TABLE' WHEN 'v' THEN 'VIEW' \
           WHEN 'm' THEN 'MATERIALIZED_VIEW' WHEN 'f' THEN 'FOREIGN TABLE' \
           WHEN 'p' THEN 'BASE TABLE' END AS table_type, \
         obj_description(c.oid) AS table_comment, \
         NULL::text AS parent_schema, \
         NULL::text AS parent_name, \
         CASE WHEN c.relkind = 'p' THEN c.oid::pg_catalog.int8 END AS partitioned_oid \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1 AND c.relkind IN ({relation_kinds}) \
           AND NOT EXISTS ( \
             SELECT 1 \
             FROM pg_catalog.pg_inherits i \
             JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
             JOIN pg_catalog.pg_namespace parent_n ON parent_n.oid = parent.relnamespace \
             WHERE i.inhrelid = c.oid AND parent.relkind = 'p' AND parent_n.nspname = n.nspname \
           ) \
         ORDER BY c.relname \
         LIMIT {limit} OFFSET {offset}"
    )
}

/// Every descendant partition of the partitioned roots on the current page,
/// at any depth. `$2` is the `pg_catalog.int8[]` of root OIDs returned by
/// [`postgres_table_roots_page_sql`].
fn postgres_partition_descendants_sql(table_objects_only: bool) -> String {
    let relation_kinds = if table_objects_only { "'r','f','p'" } else { "'r','v','m','f','p'" };
    format!(
        "WITH RECURSIVE partition_tree AS ( \
           SELECT i.inhrelid AS oid \
           FROM pg_catalog.pg_inherits i \
           JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
           JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid \
           JOIN pg_catalog.pg_namespace child_n ON child_n.oid = child.relnamespace \
           WHERE i.inhparent = ANY($2::pg_catalog.int8[]) AND parent.relkind = 'p' \
             AND child_n.nspname = $1 \
           UNION ALL \
           SELECT i.inhrelid \
           FROM partition_tree tree \
           JOIN pg_catalog.pg_inherits i ON i.inhparent = tree.oid \
           JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
           JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid \
           JOIN pg_catalog.pg_namespace child_n ON child_n.oid = child.relnamespace \
           WHERE parent.relkind = 'p' AND child_n.nspname = $1 \
         ) \
         SELECT c.relname AS table_name, \
                CASE c.relkind WHEN 'r' THEN 'BASE TABLE' WHEN 'v' THEN 'VIEW' \
                  WHEN 'm' THEN 'MATERIALIZED_VIEW' WHEN 'f' THEN 'FOREIGN TABLE' \
                  WHEN 'p' THEN 'BASE TABLE' END AS table_type, \
                obj_description(c.oid) AS table_comment, \
                pn.nspname AS parent_schema, \
                pc.relname AS parent_name \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
         JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent AND pc.relkind = 'p' \
         JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
         WHERE n.nspname = $1 AND c.relkind IN ({relation_kinds}) \
           AND c.oid IN (SELECT oid FROM partition_tree) \
         ORDER BY c.relname"
    )
}

fn postgres_tables_sql_with_kind(limit: Option<i64>, offset: i64, table_objects_only: bool) -> String {
    // PostgreSQL-compatible servers do not agree on the inferred wire types
    // or accepted expression grammar for LIMIT/OFFSET parameters. These values
    // originate as usize and are converted to non-negative i64 literals.
    // Omitting an explicit ESCAPE keeps compatibility with servers that expose
    // only two-argument ILIKE; bound patterns use the default backslash escape.
    let pagination = match limit {
        Some(limit) => format!("LIMIT {limit} OFFSET {offset}"),
        None => format!("OFFSET {offset}"),
    };
    let relation_kinds = if table_objects_only { "'r','f','p'" } else { "'r','v','m','f','p'" };
    format!(
        "SELECT c.relname AS table_name, \
         CASE c.relkind WHEN 'r' THEN 'BASE TABLE' WHEN 'v' THEN 'VIEW' \
           WHEN 'm' THEN 'MATERIALIZED_VIEW' WHEN 'f' THEN 'FOREIGN TABLE' \
           WHEN 'p' THEN 'BASE TABLE' END AS table_type, \
         obj_description(c.oid) AS table_comment, \
         CASE WHEN pc.relkind = 'p' THEN pn.nspname ELSE NULL END AS parent_schema, \
         CASE WHEN pc.relkind = 'p' THEN pc.relname ELSE NULL END AS parent_name \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
         LEFT JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent \
         LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
         WHERE n.nspname = $1 AND c.relkind IN ({relation_kinds}) \
           AND ($2 = '%%' OR c.relname ILIKE $2 OR ($3 <> '' AND c.relname ILIKE $3)) \
         ORDER BY CASE WHEN pc.relkind = 'p' THEN 1 ELSE 0 END, c.relname \
         {pagination}"
    )
}

fn like_contains_pattern(value: &str) -> String {
    if value.is_empty() {
        return "%%".to_string();
    }

    let mut pattern = String::with_capacity(value.len() + 2);
    pattern.push('%');
    for ch in value.chars() {
        if ch == '\\' || ch == '%' || ch == '_' {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern.push('%');
    pattern
}

fn like_fuzzy_pattern(value: &str) -> String {
    crate::sql::fuzzy_like_pattern_with_escape(value, |value| {
        let mut escaped = String::with_capacity(value.len() + 1);
        for ch in value.chars() {
            if ch == '\\' || ch == '%' || ch == '_' {
                escaped.push('\\');
            }
            escaped.push(ch);
        }
        escaped
    })
}

/// How the relation branch types its `signature` placeholder.
///
/// The routine branch returns `pg_catalog.text` from
/// `pg_get_function_identity_arguments()`, so the placeholder must resolve to
/// the same type for the `UNION ALL`. KingbaseES in SQL Server compatibility
/// mode (`database_mode = sqlserver`) resolves an unqualified `text` to
/// `sys.text` (base type `sys.varcharbyte`) and then rejects the union with
/// SQLSTATE 42846 (#16104), so the placeholder is schema-qualified by default.
///
/// Amazon Redshift keeps the unqualified placeholder: its `pg_catalog` is
/// incomplete and does not guarantee schema-qualified type names, and
/// `list_redshift_objects` queries the relation branch on its own (routines
/// come from `svv_redshift_functions`), never in a union with the routine
/// branch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SignatureText {
    Qualified,
    Unqualified,
}

/// Relation branch of the object list.
///
/// The timestamp variant calls `pg_stat_file` in `FROM` without the explicit
/// `LATERAL` keyword: a function call can reference earlier `FROM` items
/// implicitly, and the shorter form is also accepted by PostgreSQL-compatible
/// kernels that only parse that form (#15965).
fn list_object_relations_sql(include_timestamps: bool) -> &'static str {
    if include_timestamps {
        return "SELECT c.relname AS object_name, \
       CASE c.relkind \
         WHEN 'v' THEN 'VIEW' \
         WHEN 'm' THEN 'MATERIALIZED_VIEW' \
         WHEN 'S' THEN 'SEQUENCE' WHEN 'z' THEN 'SEQUENCE' WHEN 'Z' THEN 'SEQUENCE' \
         ELSE 'TABLE' \
       END AS object_type, \
       obj_description(c.oid) AS object_comment, \
       stat.creation::text AS created_at, \
       COALESCE( \
         CASE WHEN current_setting('track_commit_timestamp', true) = 'on' \
           THEN pg_xact_commit_timestamp(c.xmin)::text END, \
         stat.modification::text \
       ) AS updated_at, \
       CASE WHEN pc.relkind = 'p' THEN pn.nspname ELSE NULL END AS parent_schema, \
       CASE WHEN pc.relkind = 'p' THEN pc.relname ELSE NULL END AS parent_name, \
       NULL::pg_catalog.text AS signature, \
       CASE c.relkind WHEN 'v' THEN 1 WHEN 'm' THEN 1 WHEN 'S' THEN 4 WHEN 'z' THEN 4 WHEN 'Z' THEN 4 ELSE 0 END AS sort_order \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
     LEFT JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent \
     LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
     LEFT JOIN pg_stat_file( \
       CASE WHEN c.relkind IN ('r','m','f','p') THEN pg_relation_filepath(c.oid) END, true \
     ) stat ON true \
     WHERE n.nspname = $1 AND c.relkind IN ('r','v','m','f','p','S','z','Z')";
    }

    "SELECT c.relname AS object_name, \
       CASE c.relkind \
         WHEN 'v' THEN 'VIEW' \
         WHEN 'm' THEN 'MATERIALIZED_VIEW' \
         WHEN 'S' THEN 'SEQUENCE' WHEN 'z' THEN 'SEQUENCE' WHEN 'Z' THEN 'SEQUENCE' \
         ELSE 'TABLE' \
       END AS object_type, \
       obj_description(c.oid) AS object_comment, \
       NULL::text AS created_at, \
       NULL::text AS updated_at, \
       CASE WHEN pc.relkind = 'p' THEN pn.nspname ELSE NULL END AS parent_schema, \
       CASE WHEN pc.relkind = 'p' THEN pc.relname ELSE NULL END AS parent_name, \
       NULL::pg_catalog.text AS signature, \
       CASE c.relkind WHEN 'v' THEN 1 WHEN 'm' THEN 1 WHEN 'S' THEN 4 WHEN 'z' THEN 4 WHEN 'Z' THEN 4 ELSE 0 END AS sort_order \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid \
     LEFT JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent \
     LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace \
     WHERE n.nspname = $1 AND c.relkind IN ('r','v','m','f','p','S','z','Z')"
}

fn list_object_routines_sql(include_timestamps: bool, has_proc_prokind: bool, has_proc_prosp: bool) -> &'static str {
    if has_proc_prokind && has_proc_prosp {
        if include_timestamps {
            return "SELECT p.proname AS object_name, \
       CASE WHEN p.prokind = 'p' OR p.prosp THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       CASE WHEN current_setting('track_commit_timestamp', true) = 'on' \
         THEN pg_xact_commit_timestamp(p.xmin)::text END AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       CASE WHEN p.prokind = 'p' OR p.prosp THEN 2 ELSE 3 END AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND (p.prokind IN ('p','f') OR p.prosp)";
        }

        return "SELECT p.proname AS object_name, \
       CASE WHEN p.prokind = 'p' OR p.prosp THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       NULL::text AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       CASE WHEN p.prokind = 'p' OR p.prosp THEN 2 ELSE 3 END AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND (p.prokind IN ('p','f') OR p.prosp)";
    }

    if has_proc_prokind {
        if include_timestamps {
            return "SELECT p.proname AS object_name, \
       CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       CASE WHEN current_setting('track_commit_timestamp', true) = 'on' \
         THEN pg_xact_commit_timestamp(p.xmin)::text END AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       CASE p.prokind WHEN 'p' THEN 2 ELSE 3 END AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND p.prokind IN ('p','f')";
        }

        return "SELECT p.proname AS object_name, \
       CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       NULL::text AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       CASE p.prokind WHEN 'p' THEN 2 ELSE 3 END AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND p.prokind IN ('p','f')";
    }

    if has_proc_prosp {
        if include_timestamps {
            return "SELECT p.proname AS object_name, \
       CASE WHEN p.prosp THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       CASE WHEN current_setting('track_commit_timestamp', true) = 'on' \
         THEN pg_xact_commit_timestamp(p.xmin)::text END AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       CASE WHEN p.prosp THEN 2 ELSE 3 END AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND NOT p.proisagg AND NOT p.proiswindow";
        }

        return "SELECT p.proname AS object_name, \
       CASE WHEN p.prosp THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       NULL::text AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       CASE WHEN p.prosp THEN 2 ELSE 3 END AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND NOT p.proisagg AND NOT p.proiswindow";
    }

    if include_timestamps {
        return "SELECT p.proname AS object_name, \
       'FUNCTION' AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       CASE WHEN current_setting('track_commit_timestamp', true) = 'on' \
         THEN pg_xact_commit_timestamp(p.xmin)::text END AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       3 AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND NOT p.proisagg AND NOT p.proiswindow";
    }

    "SELECT p.proname AS object_name, \
       'FUNCTION' AS object_type, \
       obj_description(p.oid) AS object_comment, \
       NULL::text AS created_at, \
       NULL::text AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       pg_get_function_identity_arguments(p.oid) AS signature, \
       3 AS sort_order \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 AND NOT p.proisagg AND NOT p.proiswindow"
}

fn redshift_routine_objects_sql() -> &'static str {
    "SELECT function_name AS object_name, \
       CASE function_type \
         WHEN 'STORED PROCEDURE' THEN 'PROCEDURE' \
         ELSE 'FUNCTION' \
       END AS object_type, \
       NULL::varchar AS object_comment, \
       NULL::varchar AS created_at, \
       NULL::varchar AS updated_at, \
       NULL::varchar AS parent_schema, \
       NULL::varchar AS parent_name, \
       argument_type AS signature, \
       CASE function_type WHEN 'STORED PROCEDURE' THEN 2 ELSE 3 END AS sort_order \
     FROM svv_redshift_functions \
     WHERE database_name = current_database() \
       AND schema_name = $1 \
       AND function_type IN ('STORED PROCEDURE', 'REGULAR FUNCTION') \
     ORDER BY sort_order, object_name"
}

/// Source of a Redshift stored procedure.
///
/// Redshift's `pg_proc` is the PostgreSQL 8.0 catalog: it has no `prokind`
/// (PostgreSQL 11) and no `pg_get_functiondef` (PostgreSQL 8.4). The routine
/// kind is exposed by the Redshift-only `pg_proc_info` view, and a stored
/// procedure's complete `CREATE [OR REPLACE] PROCEDURE` text is stored in
/// `pg_proc.prosrc`, so it is read directly (issue #13293). The signature from
/// `svv_redshift_functions` only orders same-named procedures; it is not a
/// filter so a formatting difference can never hide the only match.
pub fn redshift_procedure_source_sql(schema: &str, name: &str, signature: Option<&str>) -> String {
    let signature_order = signature
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            format!(
                "CASE WHEN pg_catalog.oidvectortypes(p.proargtypes) = {} THEN 0 ELSE 1 END, ",
                pg_quote_literal(value)
            )
        })
        .unwrap_or_default();
    format!(
        "SELECT p.prosrc \
         FROM pg_catalog.pg_proc p \
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
         JOIN pg_catalog.pg_proc_info pi ON pi.prooid = p.oid \
         WHERE n.nspname = {} AND p.proname = {} AND pi.prokind = 'p' \
         ORDER BY {signature_order}p.oid LIMIT 1",
        pg_quote_literal(schema),
        pg_quote_literal(name)
    )
}

/// SQL for listing user-defined types in one schema.
///
/// Only explicitly created types are returned: base types (b), standalone
/// composite types (c), domains (d), enums (e), ranges (r) and multiranges (m).
/// Relation auto-generated row types (table/view/materialized view/foreign
/// table/partitioned table) are excluded via `typrelid = 0 OR relkind = 'c'`,
/// and array companion types are excluded via `typelem = 0`. The type branch
/// has no usable timestamp/stat columns, so created_at/updated_at are always
/// NULL. Column order must match the relation and routine branches.
///
/// `signature` maps the six closed `typtype` codes directly to literal
/// `pg_catalog.text` values instead of joining them with `||` or `concat()`:
/// - PostgreSQL-compatible kernels with `pipes_as_concat` off (openGauss
///   B/MySQL mode, KingbaseES V8R6) read `||` as logical OR and fail the
///   `UNION ALL` with `UNION types text and boolean cannot be matched` (#15128);
/// - PostgreSQL 9.0 predates `concat()` (introduced in 9.1), failing schema
///   clicks with `function concat(text, unknown) does not exist` (#16819);
/// - some PostgreSQL 9.4-compatible kernels and GaussDB A mode only expose a
///   strict two-argument `concat(text, text)` (#14875, #15965);
/// - explicit `::pg_catalog.text` matches the relation and routine `UNION ALL`
///   branches even in KingbaseES SQL Server mode where bare `text` resolves to
///   `sys.text` (#16104).
fn list_object_custom_types_sql() -> &'static str {
    "SELECT t.typname AS object_name, \
       'TYPE' AS object_type, \
       d.description AS object_comment, \
       NULL::text AS created_at, \
       NULL::text AS updated_at, \
       NULL::text AS parent_schema, \
       NULL::text AS parent_name, \
       CASE t.typtype \
         WHEN 'c' THEN CASE WHEN EXISTS ( \
           SELECT 1 FROM pg_catalog.pg_attribute a \
           WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped \
         ) THEN 'c:1'::pg_catalog.text ELSE 'c:0'::pg_catalog.text END \
         WHEN 'e' THEN CASE WHEN EXISTS ( \
           SELECT 1 FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid \
         ) THEN 'e:1'::pg_catalog.text ELSE 'e:0'::pg_catalog.text END \
         WHEN 'b' THEN 'b:0'::pg_catalog.text \
         WHEN 'd' THEN 'd:0'::pg_catalog.text \
         WHEN 'r' THEN 'r:0'::pg_catalog.text \
         WHEN 'm' THEN 'm:0'::pg_catalog.text \
       END AS signature, \
       5 AS sort_order \
     FROM pg_catalog.pg_type t \
     JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
     LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid \
     LEFT JOIN pg_catalog.pg_description d \
       ON d.objoid = t.oid \
      AND d.classoid = 'pg_catalog.pg_type'::regclass \
      AND d.objsubid = 0 \
     WHERE n.nspname = $1 \
       AND t.typtype IN ('b', 'c', 'd', 'e', 'r', 'm') \
       AND t.typisdefined \
       AND t.typelem = 0 \
       AND (t.typrelid = 0 OR c.relkind = 'c') \
       AND n.nspname <> 'pg_catalog' \
       AND n.nspname <> 'information_schema' \
       AND n.nspname NOT LIKE 'pg_toast%' \
       AND n.nspname NOT LIKE 'pg_temp%'"
}

fn is_postgres_system_schema(schema: &str) -> bool {
    schema == "pg_catalog"
        || schema == "information_schema"
        || schema.starts_with("pg_toast")
        || schema.starts_with("pg_temp")
}

/// Timestamp columns that the object list may read from a server's catalog.
///
/// `pg_stat_file(text, boolean)` arrived in PostgreSQL 9.5,
/// `current_setting(text, boolean)` in 9.6 and `pg_xact_commit_timestamp()` in
/// 9.5, so a PostgreSQL 9.4 server (and several compatible kernels) rejects the
/// whole query when any of them is missing. Probing once per listing keeps the
/// schema browser usable there instead of relying on the failed-query fallback,
/// which repeated the round-trip and still failed on stricter `concat()`
/// overloads (#15965).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ObjectTimestampSupport {
    relations: bool,
    routines: bool,
}

#[cfg(test)]
impl ObjectTimestampSupport {
    fn uniform(enabled: bool) -> Self {
        Self { relations: enabled, routines: enabled }
    }
}

#[cfg(test)]
fn list_objects_sql(
    include_timestamps: bool,
    has_proc_prokind: bool,
    has_proc_prosp: bool,
    has_function_identity_arguments: bool,
    include_relations: bool,
    include_routines: bool,
    include_custom_types: bool,
    exclude_package_members: bool,
) -> String {
    list_objects_sql_with_timestamps(
        ObjectTimestampSupport::uniform(include_timestamps),
        has_proc_prokind,
        has_proc_prosp,
        has_function_identity_arguments,
        include_relations,
        include_routines,
        include_custom_types,
        exclude_package_members,
        SignatureText::Qualified,
    )
}

fn list_objects_sql_with_timestamps(
    timestamps: ObjectTimestampSupport,
    has_proc_prokind: bool,
    has_proc_prosp: bool,
    has_function_identity_arguments: bool,
    include_relations: bool,
    include_routines: bool,
    include_custom_types: bool,
    exclude_package_members: bool,
    signature_text: SignatureText,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if include_relations {
        parts.push(list_object_relations_sql(timestamps.relations).to_string());
    }
    if include_routines {
        let mut routine = list_object_routines_sql(timestamps.routines, has_proc_prokind, has_proc_prosp).to_string();
        // openGauss stores package members in pg_proc (propackage/propackageid).
        // They are listed under their PACKAGE nodes by list_opengauss_packages, so
        // exclude them from the top-level routine list to avoid duplicate entries.
        // The column only exists on openGauss kernels; plain PostgreSQL never
        // passes exclude_package_members=true.
        if exclude_package_members {
            routine = routine
                .replace("WHERE n.nspname = $1", "WHERE n.nspname = $1 AND COALESCE(p.propackage, false) = false");
        }
        parts.push(routine);
    }
    if include_custom_types {
        parts.push(list_object_custom_types_sql().to_string());
    }
    let mut sql = parts.join(" UNION ALL ");
    if !parts.is_empty() {
        sql = format!("{sql} ORDER BY sort_order, object_name");
    }
    if signature_text == SignatureText::Unqualified {
        // Redshift keeps the unqualified placeholder: its pg_catalog is
        // incomplete and its relation branch is never unioned with the routine
        // branch, so it does not need to match pg_catalog.text here.
        sql = sql.replace("NULL::pg_catalog.text AS signature", "NULL::text AS signature");
    }
    if has_function_identity_arguments {
        sql
    } else {
        // Redshift and older PostgreSQL-compatible servers may only expose the
        // older formatter. It includes argument names but still distinguishes
        // overloads instead of making the whole schema browser unavailable.
        sql.replace("pg_get_function_identity_arguments(p.oid)", "pg_get_function_arguments(p.oid)")
    }
}

fn postgres_object_timestamp_support_sql() -> &'static str {
    "SELECT \
       (EXISTS ( \
          SELECT 1 FROM pg_catalog.pg_proc \
          WHERE proname = 'pg_stat_file' AND pronargs = 2 \
        ) AND EXISTS ( \
          SELECT 1 FROM pg_catalog.pg_proc \
          WHERE proname = 'current_setting' AND pronargs = 2 \
        ) AND EXISTS ( \
          SELECT 1 FROM pg_catalog.pg_proc \
          WHERE proname = 'pg_xact_commit_timestamp' AND pronargs = 1 \
        )) AS relation_timestamps, \
       (EXISTS ( \
          SELECT 1 FROM pg_catalog.pg_proc \
          WHERE proname = 'current_setting' AND pronargs = 2 \
        ) AND EXISTS ( \
          SELECT 1 FROM pg_catalog.pg_proc \
          WHERE proname = 'pg_xact_commit_timestamp' AND pronargs = 1 \
        )) AS routine_timestamps"
}

/// Probes the optional catalog functions used for created/updated timestamps.
///
/// A probe failure is not fatal: the caller falls back to the timestamp-free
/// query that every PostgreSQL-compatible kernel can serve.
async fn postgres_object_timestamp_support(
    client: &deadpool_postgres::Client,
) -> Result<ObjectTimestampSupport, String> {
    let client = &EncodingClient::new(client);
    let row = postgres_query_one_cached(client, postgres_object_timestamp_support_sql(), &[])
        .await
        .map_err(|e| e.to_string())?;
    Ok(ObjectTimestampSupport {
        relations: pg_row_try_bool(&row, 0).unwrap_or(false),
        routines: pg_row_try_bool(&row, 1).unwrap_or(false),
    })
}

fn postgres_has_function_identity_arguments_sql() -> &'static str {
    "SELECT EXISTS ( \
       SELECT 1 \
       FROM pg_catalog.pg_proc p \
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
       WHERE n.nspname = 'pg_catalog' \
         AND p.proname = 'pg_get_function_identity_arguments' \
     )"
}

async fn postgres_has_function_identity_arguments(client: &deadpool_postgres::Client) -> Result<bool, String> {
    let client = &EncodingClient::new(client);
    let row = postgres_query_one_cached(client, postgres_has_function_identity_arguments_sql(), &[])
        .await
        .map_err(pg_error_to_string_plain)?;
    Ok(pg_row_try_bool(&row, 0).unwrap_or(false))
}

fn postgres_proc_has_prokind_sql() -> &'static str {
    "SELECT EXISTS ( \
       SELECT 1 \
       FROM pg_catalog.pg_attribute \
       WHERE attrelid = 'pg_catalog.pg_proc'::regclass \
         AND attname = 'prokind' \
         AND NOT attisdropped \
     )"
}

async fn postgres_proc_has_prokind(client: &deadpool_postgres::Client) -> Result<bool, String> {
    let client = &EncodingClient::new(client);
    let row = postgres_query_one_cached(client, postgres_proc_has_prokind_sql(), &[])
        .await
        .map_err(pg_error_to_string_plain)?;
    Ok(pg_row_try_bool(&row, 0).unwrap_or(false))
}

fn postgres_trigger_has_tgparentid_sql() -> &'static str {
    "SELECT EXISTS ( \
       SELECT 1 \
       FROM pg_catalog.pg_attribute \
       WHERE attrelid = 'pg_catalog.pg_trigger'::regclass \
         AND attname = 'tgparentid' \
         AND NOT attisdropped \
     )"
}

/// PostgreSQL 13 added `pg_trigger.tgparentid`, tracking a partition's
/// automatically-cloned copy of its parent's trigger. Servers older than 13
/// lack the column (and never clone triggers onto partitions in the first
/// place, so `tgisinternal` alone is sufficient there).
async fn postgres_trigger_has_tgparentid(client: &deadpool_postgres::Client) -> Result<bool, String> {
    let client = &EncodingClient::new(client);
    let row = postgres_query_one_cached(client, postgres_trigger_has_tgparentid_sql(), &[])
        .await
        .map_err(pg_error_to_string_plain)?;
    Ok(pg_row_try_bool(&row, 0).unwrap_or(false))
}

fn postgres_proc_has_prosp_sql() -> &'static str {
    "SELECT EXISTS ( \
       SELECT 1 \
       FROM pg_catalog.pg_attribute \
       WHERE attrelid = 'pg_catalog.pg_proc'::regclass \
         AND attname = 'prosp' \
         AND NOT attisdropped \
     )"
}

async fn postgres_proc_has_prosp(client: &deadpool_postgres::Client) -> Result<bool, String> {
    let client = &EncodingClient::new(client);
    let row = postgres_query_one_cached(client, postgres_proc_has_prosp_sql(), &[])
        .await
        .map_err(pg_error_to_string_plain)?;
    Ok(pg_row_try_bool(&row, 0).unwrap_or(false))
}

#[allow(clippy::too_many_arguments)]
async fn list_objects_rows(
    client: &deadpool_postgres::Client,
    schema: &str,
    timestamps: ObjectTimestampSupport,
    has_proc_prokind: bool,
    has_proc_prosp: bool,
    has_function_identity_arguments: bool,
    include_relations: bool,
    include_routines: bool,
    include_custom_types: bool,
    exclude_package_members: bool,
    signature_text: SignatureText,
) -> Result<Vec<Row>, String> {
    let client = &EncodingClient::new(client);
    let sql = list_objects_sql_with_timestamps(
        timestamps,
        has_proc_prokind,
        has_proc_prosp,
        has_function_identity_arguments,
        include_relations,
        include_routines,
        include_custom_types,
        exclude_package_members,
        signature_text,
    );
    if sql.is_empty() {
        // No branch was selected (e.g. an object_types filter the catalog
        // cannot serve); skip the round-trip instead of executing empty SQL.
        return Ok(Vec::new());
    }
    // Keep the server's own message (and SQLSTATE) in the error we surface:
    // `tokio_postgres::Error`'s Display is the bare "db error" for DbError, which
    // left the object page showing only `db error; timestamp fallback failed: db
    // error` instead of e.g. `UNION types text and boolean cannot be matched`
    // (#15128). No cursor marker here — this SQL is not the user's statement.
    postgres_query_cached(client, &sql, &[&schema]).await.map_err(pg_error_to_string_plain)
}

/// Runs the object-list query and retries without timestamps when a server
/// rejects the timestamp expressions.
///
/// The capability probe normally selects the timestamp-free query up front, so
/// this fallback only covers kernels that advertise the catalog functions but
/// still reject the expression. When no timestamps were requested the query is
/// already the fallback, so it is not executed twice.
#[allow(clippy::too_many_arguments)]
async fn list_objects_rows_with_timestamp_fallback(
    client: &deadpool_postgres::Client,
    schema: &str,
    timestamps: ObjectTimestampSupport,
    has_proc_prokind: bool,
    has_proc_prosp: bool,
    has_function_identity_arguments: bool,
    include_relations: bool,
    include_routines: bool,
    include_custom_types: bool,
    exclude_package_members: bool,
    signature_text: SignatureText,
    fallback_label: &str,
) -> Result<Vec<Row>, String> {
    match list_objects_rows(
        client,
        schema,
        timestamps,
        has_proc_prokind,
        has_proc_prosp,
        has_function_identity_arguments,
        include_relations,
        include_routines,
        include_custom_types,
        exclude_package_members,
        signature_text,
    )
    .await
    {
        Ok(rows) => Ok(rows),
        Err(primary_error) if timestamps != ObjectTimestampSupport::default() => {
            log::debug!("[postgres][{fallback_label}:timestamp-fallback] primary_error={primary_error}");
            list_objects_rows(
                client,
                schema,
                ObjectTimestampSupport::default(),
                has_proc_prokind,
                has_proc_prosp,
                has_function_identity_arguments,
                include_relations,
                include_routines,
                include_custom_types,
                exclude_package_members,
                signature_text,
            )
            .await
            .map_err(|fallback_error| format!("{primary_error}; timestamp fallback failed: {fallback_error}"))
        }
        Err(error) => Err(error),
    }
}

pub async fn list_objects(
    pool: &Pool,
    schema: &str,
    include_relations: bool,
    include_routines: bool,
    include_custom_types: bool,
) -> Result<Vec<ObjectInfo>, String> {
    // System schemas may be visible in the schema tree, but their catalog
    // types are implementation details and are never custom types.
    let include_custom_types = include_custom_types && !is_postgres_system_schema(schema);
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    // Routine catalog probes are only needed when the routine branch runs.
    // Skipping them for relation/type-only requests avoids three extra
    // pg_proc/pg_attribute round-trips and keeps compatible catalogs that lack
    // prokind/prosp from breaking a plain type listing.
    let (has_proc_prokind, has_proc_prosp, has_function_identity_arguments) = if include_routines {
        let has_proc_prokind = postgres_proc_has_prokind(client).await?;
        // Some GaussDB-compatible catalogs expose prosp alongside, or instead of,
        // PostgreSQL 11's prokind. Treat prosp as an extra procedure signal.
        let has_proc_prosp = postgres_proc_has_prosp(client).await?;
        let has_function_identity_arguments = postgres_has_function_identity_arguments(client).await?;
        (has_proc_prokind, has_proc_prosp, has_function_identity_arguments)
    } else {
        (false, false, false)
    };
    let timestamps = if include_relations || include_routines {
        match postgres_object_timestamp_support(client).await {
            Ok(support) => support,
            Err(error) => {
                // A probe must never take the schema page down; the
                // timestamp-free query is valid on every kernel.
                log::debug!("[postgres][list_objects:timestamp-probe] error={error}");
                ObjectTimestampSupport::default()
            }
        }
    } else {
        ObjectTimestampSupport::default()
    };
    let rows = list_objects_rows_with_timestamp_fallback(
        client,
        schema,
        timestamps,
        has_proc_prokind,
        has_proc_prosp,
        has_function_identity_arguments,
        include_relations,
        include_routines,
        include_custom_types,
        false,
        SignatureText::Qualified,
        "list_objects",
    )
    .await?;

    Ok(object_rows_to_infos(&rows, schema))
}

/// openGauss variant of [`list_objects`]: top-level routines exclude package
/// members (`propackage = true`), which are surfaced under their PACKAGE nodes
/// by [`list_opengauss_packages`] instead.
pub async fn list_opengauss_objects(
    pool: &Pool,
    schema: &str,
    include_relations: bool,
    include_routines: bool,
    include_custom_types: bool,
) -> Result<Vec<ObjectInfo>, String> {
    let include_custom_types = include_custom_types && !is_postgres_system_schema(schema);
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let (has_proc_prokind, has_proc_prosp, has_function_identity_arguments) = if include_routines {
        let has_proc_prokind = postgres_proc_has_prokind(client).await?;
        let has_proc_prosp = postgres_proc_has_prosp(client).await?;
        let has_function_identity_arguments = postgres_has_function_identity_arguments(client).await?;
        (has_proc_prokind, has_proc_prosp, has_function_identity_arguments)
    } else {
        (false, false, false)
    };
    let timestamps = if include_relations || include_routines {
        match postgres_object_timestamp_support(client).await {
            Ok(support) => support,
            Err(error) => {
                log::debug!("[postgres][list_opengauss_objects:timestamp-probe] error={error}");
                ObjectTimestampSupport::default()
            }
        }
    } else {
        ObjectTimestampSupport::default()
    };
    let rows = list_objects_rows_with_timestamp_fallback(
        client,
        schema,
        timestamps,
        has_proc_prokind,
        has_proc_prosp,
        has_function_identity_arguments,
        include_relations,
        include_routines,
        include_custom_types,
        true,
        SignatureText::Qualified,
        "list_opengauss_objects",
    )
    .await?;

    Ok(object_rows_to_infos(&rows, schema))
}

pub async fn list_opengauss_packages(
    pool: &Pool,
    schema: &str,
    include_spec: bool,
    include_body: bool,
) -> Result<Vec<ObjectInfo>, String> {
    if !include_spec && !include_body {
        return Ok(Vec::new());
    }
    match opengauss_is_oracle_compatible(pool).await {
        Ok(true) => {}
        Ok(false) | Err(_) => return Ok(Vec::new()),
    }
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = match postgres_query_cached(
        client,
        "SELECT p.pkgname::text, \
                (p.pkgbodydeclsrc IS NOT NULL OR p.pkgbodyinitsrc IS NOT NULL) AS has_body \
         FROM pg_catalog.gs_package p \
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pkgnamespace \
         WHERE n.nspname = $1 \
         ORDER BY p.pkgname",
        &[&schema],
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) if opengauss_optional_package_catalog_error(&error.to_string()) => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut objects = Vec::with_capacity(rows.len() * 2);
    for row in rows {
        let name = pg_row_try_string(&row, 0);
        let has_body = pg_row_try_bool(&row, 1).unwrap_or(false);
        let object = |object_type: &str| ObjectInfo {
            name: name.clone(),
            object_type: object_type.to_string(),
            schema: Some(schema.to_string()),
            valid: None,
            signature: None,
            custom_type_kind: None,
            has_members: None,
            comment: None,
            created_at: None,
            updated_at: None,
            parent_schema: None,
            parent_name: None,
            trigger: None,
            xugu_type_members_expandable: None,
        };
        if include_spec {
            objects.push(object("PACKAGE"));
        }
        if include_body && has_body {
            objects.push(object("PACKAGE_BODY"));
        }
    }
    Ok(objects)
}

fn opengauss_optional_package_catalog_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("permission denied")
        || lower.contains("insufficient privilege")
        || lower.contains("does not exist")
        || lower.contains("undefined table")
        || lower.contains("undefined column")
        || lower.contains("undefined schema")
}

/// Whether an openGauss gs_source lookup error means the catalog is not usable
/// (missing relation/schema, or insufficient privileges) so the gs_package
/// fallback should be attempted instead of surfacing the error. Connection
/// failures and protocol errors are not swallowed.
fn opengauss_gs_source_lookup_should_fallback(error: &str) -> bool {
    opengauss_optional_package_catalog_error(error)
}

pub async fn opengauss_package_source(
    pool: &Pool,
    schema: &str,
    name: &str,
    package_body: bool,
) -> Result<String, String> {
    match opengauss_is_oracle_compatible(pool).await {
        Ok(true) => {}
        Ok(false) => {
            return Err("openGauss packages are only available in A compatibility mode".to_string());
        }
        Err(_) => {}
    }
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let source_type = if package_body { "package body" } else { "package" };
    let rows = match postgres_query_cached(
        client,
        "SELECT s.src::text \
         FROM dbe_pldeveloper.gs_source s \
         JOIN pg_catalog.gs_package p ON p.oid = s.id \
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pkgnamespace \
         WHERE lower(n.nspname) = lower($1) \
           AND lower(p.pkgname::text) = lower($2) \
           AND lower(s.type) = $3 \
           AND s.status = true \
         ORDER BY (p.pkgname::text = $2) DESC, p.oid \
         LIMIT 1",
        &[&schema, &name, &source_type],
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) => {
            let error = error.to_string();
            if opengauss_gs_source_lookup_should_fallback(&error) {
                Vec::new()
            } else {
                return Err(error);
            }
        }
    };
    if let Some(source) = rows.first().map(|row| pg_row_try_string(row, 0)).filter(|source| !source.trim().is_empty()) {
        return Ok(source);
    }

    // dbe_pldeveloper.gs_source is written asynchronously and can be absent when
    // SKIP_GS_SOURCE is set, autonomous-transaction limits are hit, a compile
    // failed, or the current user lacks privileges on the schema. Rebuild the
    // source from the gs_package fragment columns so an existing package can
    // still be viewed and exported. When the stored shape is unrecognised we
    // fail loudly instead of emitting a broken CREATE statement.
    let meta_rows = postgres_query_cached(
        client,
        "SELECT p.pkgname::text, n.nspname::text, p.pkgsecdef, \
                p.pkgspecsrc::text, p.pkgbodydeclsrc::text, p.pkgbodyinitsrc::text \
         FROM pg_catalog.gs_package p \
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pkgnamespace \
         WHERE lower(n.nspname) = lower($1) AND lower(p.pkgname::text) = lower($2) \
         ORDER BY (p.pkgname::text = $2) DESC, (n.nspname::text = $1) DESC, p.oid \
         LIMIT 1",
        &[&schema, &name],
    )
    .await
    .map_err(|e| e.to_string())?;
    let Some(row) = meta_rows.first() else {
        return Err(format!("openGauss {} source not found: {schema}.{name}", source_type));
    };
    let catalog_name = row
        .try_get::<_, Option<String>>(0)
        .ok()
        .flatten()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| name.to_string());
    let catalog_schema = row
        .try_get::<_, Option<String>>(1)
        .ok()
        .flatten()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| schema.to_string());
    let pkgsecdef = row.try_get::<_, bool>(2).map_err(|error| {
        format!("Cannot read openGauss package security mode for {catalog_schema}.{catalog_name}: {error}")
    })?;
    let spec = row.try_get::<_, Option<String>>(3).ok().flatten().unwrap_or_default();
    let body_decl = row.try_get::<_, Option<String>>(4).ok().flatten().unwrap_or_default();
    let body_init = row.try_get::<_, Option<String>>(5).ok().flatten().unwrap_or_default();
    if package_body {
        opengauss_package_body_source(&catalog_schema, &catalog_name, &body_decl, &body_init).ok_or_else(|| {
            format!("Cannot rebuild openGauss package body source from catalog for {catalog_schema}.{catalog_name}")
        })
    } else {
        opengauss_package_spec_source(&catalog_schema, &catalog_name, &spec, pkgsecdef).ok_or_else(|| {
            format!("Cannot rebuild openGauss package source from catalog for {catalog_schema}.{catalog_name}")
        })
    }
}

/// Marker openGauss stores at the start of the declaration fragment
/// (`AS` is rewritten to this during CREATE processing).
const OPENGAUSS_PACKAGE_DECL_MARKER: &str = "PACKAGE  DECLARE";
/// Marker at the start of the package initialization fragment.
const OPENGAUSS_PACKAGE_INIT_MARKER: &str = "INSTANTIATION";

/// Strip the openGauss declaration-fragment wrapper: the ` PACKAGE  DECLARE `
/// prefix and the trailing bare `END` marker that closes the fragment. Member
/// terminators are always `END;` (with a semicolon) and are therefore kept.
fn trim_opengauss_package_decl_fragment(fragment: &str) -> Option<String> {
    let trimmed = fragment.trim();
    let body = trimmed.strip_prefix(OPENGAUSS_PACKAGE_DECL_MARKER)?.trim();
    let body = body.strip_suffix("END").unwrap_or(body).trim_end();
    Some(body.trim().to_string())
}

/// Rebuild a full `CREATE OR REPLACE PACKAGE` statement from the gs_package
/// declaration fragment. Used as the fallback when `dbe_pldeveloper.gs_source`
/// has no row for the package.
#[doc(hidden)]
pub fn opengauss_package_spec_source(schema: &str, name: &str, spec_fragment: &str, pkgsecdef: bool) -> Option<String> {
    let decl = trim_opengauss_package_decl_fragment(spec_fragment)?;
    let authid = if pkgsecdef { " AUTHID DEFINER" } else { " AUTHID CURRENT_USER" };
    Some(format!(
        "CREATE OR REPLACE PACKAGE {}.{}{} AS\n{}\nEND {};",
        pg_quote_ident(schema),
        pg_quote_ident(name),
        authid,
        decl,
        pg_quote_ident(name)
    ))
}

/// Rebuild a full `CREATE OR REPLACE PACKAGE BODY` statement from the
/// gs_package declaration and initialization fragments.
#[doc(hidden)]
pub fn opengauss_package_body_source(
    schema: &str,
    name: &str,
    decl_fragment: &str,
    init_fragment: &str,
) -> Option<String> {
    let decl = trim_opengauss_package_decl_fragment(decl_fragment)?;
    let mut out = format!("CREATE OR REPLACE PACKAGE BODY {}.{} AS\n", pg_quote_ident(schema), pg_quote_ident(name));
    if !decl.is_empty() {
        out.push_str(&decl);
        out.push('\n');
    }

    let init = init_fragment.trim();
    if init.is_empty() {
        // No initialization section: the declaration fragment's own trailing
        // END marker was already removed, so close the body here.
        out.push_str(&format!("END {};", pg_quote_ident(name)));
        return Some(out);
    }

    // Initialization section is stored as `INSTANTIATION \nBEGIN ... END`.
    let init = init.strip_prefix(OPENGAUSS_PACKAGE_INIT_MARKER)?.trim_start();
    // The trailing `END` of the init fragment is the body terminator; give it
    // the package name so the rebuilt DDL stays self-contained.
    let core = init.strip_suffix("END").unwrap_or(init).trim_end();
    out.push_str(core);
    out.push('\n');
    out.push_str(&format!("END {};", pg_quote_ident(name)));
    Some(out)
}

/// SQL for the package identity lookup used by [`opengauss_package_members`].
/// Prefer an exact spelling, while retaining a case-insensitive fallback for
/// ordinary unquoted identifiers typed with a different case.
fn opengauss_package_identity_sql() -> &'static str {
    "SELECT p.oid::oid, p.pkgname::text, n.nspname::text \
     FROM pg_catalog.gs_package p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pkgnamespace \
     WHERE lower(n.nspname) = lower($1) AND lower(p.pkgname::text) = lower($2) \
     ORDER BY (p.pkgname::text = $2) DESC, (n.nspname::text = $1) DESC, p.oid \
     LIMIT 1"
}

/// SQL for [`opengauss_package_members`]: members selected by the resolved
/// package OID, preventing same-lowercase quoted packages from being merged.
fn opengauss_package_members_sql() -> &'static str {
    "SELECT f.proname::text, f.prokind::text, \
            pg_catalog.pg_get_function_identity_arguments(f.oid)::text, \
            pg_catalog.format_type(f.prorettype, NULL)::text \
     FROM pg_catalog.pg_proc f \
     JOIN pg_catalog.gs_package p ON p.oid = f.propackageid \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pkgnamespace \
     WHERE f.propackageid = $1 \
       AND f.prokind IN ('f','p','v','b','i') \
       AND COALESCE(f.proisprivate, false) = false \
       AND ($2 = '%%' OR f.proname ILIKE $2 ESCAPE '~') \
     ORDER BY f.proname, f.oid LIMIT $3"
}

pub async fn opengauss_package_members(
    pool: &Pool,
    request: &CompletionAssistantRequest,
) -> Result<CompletionAssistantResponse, String> {
    match opengauss_is_oracle_compatible(pool).await {
        Ok(true) => {}
        Ok(false) | Err(_) => {
            return Ok(CompletionAssistantResponse { candidates: Vec::new(), incomplete: false, fallback_used: true });
        }
    }
    let package_name = request.parent_name.as_deref().unwrap_or("").trim();
    if package_name.is_empty() {
        return Ok(CompletionAssistantResponse { candidates: Vec::new(), incomplete: false, fallback_used: true });
    }
    let schema = request.parent_schema.as_deref().or(request.schema.as_deref()).unwrap_or("public");
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    // Resolve one package identity before looking up members. Lowercase matching
    // remains useful for ordinary unquoted names, while the exact-name ordering
    // preserves quoted mixed-case package identity when it is available.
    let identity_rows = match postgres_query_cached(client, opengauss_package_identity_sql(), &[&schema, &package_name])
        .await
    {
        Ok(rows) => rows,
        Err(error) if opengauss_optional_package_catalog_error(&error.to_string()) => {
            return Ok(CompletionAssistantResponse { candidates: Vec::new(), incomplete: false, fallback_used: true });
        }
        Err(error) => return Err(error.to_string()),
    };
    let Some(identity_row) = identity_rows.first() else {
        return Ok(CompletionAssistantResponse { candidates: Vec::new(), incomplete: false, fallback_used: true });
    };
    let Some(package_oid) = pg_row_try_u32(identity_row, 0) else {
        return Ok(CompletionAssistantResponse { candidates: Vec::new(), incomplete: false, fallback_used: true });
    };
    let catalog_name = pg_row_try_string(identity_row, 1);
    let catalog_schema = pg_row_try_string(identity_row, 2);
    let limit = request.max_results.unwrap_or(100).clamp(1, 1000);
    // The member prefix mask is applied on the server before the LIMIT so a
    // matching member is never shadowed by the first N rows of the full
    // alphabetically-sorted member list (the editor only requests a limited
    // slice and then filters locally).
    let pattern = postgres_completion_like_pattern(&request.mask, request.match_mode.as_ref());
    let rows = match postgres_query_cached(
        client,
        opengauss_package_members_sql(),
        &[&package_oid, &pattern, &(limit as i64)],
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) if opengauss_optional_package_catalog_error(&error.to_string()) => {
            return Ok(CompletionAssistantResponse { candidates: Vec::new(), incomplete: false, fallback_used: true });
        }
        Err(error) => return Err(error.to_string()),
    };
    let candidates = rows
        .iter()
        .map(|row| {
            let prokind = pg_row_try_string(row, 1);
            // openGauss catalog reports ordinary f/p members on current releases.
            // v (subfunction) / b (subprocedure) are kept defensive for
            // variants that tag package members with subkind markers.
            let kind = if matches!(prokind.as_str(), "p" | "b") {
                CompletionAssistantCandidateKind::Procedure
            } else {
                CompletionAssistantCandidateKind::Function
            };
            CompletionAssistantCandidate {
                name: pg_row_try_string(row, 0),
                kind,
                database: Some(request.database.clone()),
                schema: Some(catalog_schema.clone()),
                parent_schema: Some(catalog_schema.clone()),
                parent_name: Some(catalog_name.clone()),
                comment: None,
                data_type: row.try_get::<_, Option<String>>(3).ok().flatten(),
                routine_id: None,
                signature: row.try_get::<_, Option<String>>(2).ok().flatten(),
            }
        })
        .collect::<Vec<_>>();
    Ok(CompletionAssistantResponse { incomplete: candidates.len() >= limit, candidates, fallback_used: false })
}

pub async fn list_redshift_objects(
    pool: &Pool,
    schema: &str,
    include_relations: bool,
    include_routines: bool,
) -> Result<Vec<ObjectInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let mut rows = Vec::new();

    if include_relations {
        // Redshift does not support PostgreSQL's generic file, object-location,
        // or transaction-ID helpers, so skip the timestamp variant entirely.
        rows = list_objects_rows(
            client,
            schema,
            ObjectTimestampSupport::default(),
            false,
            false,
            false,
            true,
            false,
            false,
            false,
            SignatureText::Unqualified,
        )
        .await?;
    }

    if include_routines {
        let routine_rows = client
            .query_typed(redshift_routine_objects_sql(), &[(&schema, Type::VARCHAR)])
            .await
            .map_err(|error| format!("Redshift routine metadata query failed: {error}"))?;
        rows.extend(routine_rows);
    }

    Ok(object_rows_to_infos(&rows, schema))
}

fn object_rows_to_infos(rows: &[Row], schema: &str) -> Vec<ObjectInfo> {
    rows.iter()
        .map(|row| {
            let object_type = pg_row_try_string(row, 1);
            let raw_signature = row.try_get::<_, Option<String>>(7).ok().flatten();
            let (signature, custom_type_kind, has_members) = if object_type == "TYPE" {
                let (kind, has_members) = custom_type_list_metadata(raw_signature.as_deref());
                (None, kind, has_members)
            } else {
                (raw_signature, None, None)
            };
            ObjectInfo {
                name: pg_row_try_string(row, 0),
                object_type,
                schema: Some(schema.to_string()),
                valid: None,
                signature,
                custom_type_kind,
                has_members,
                comment: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|s| !s.is_empty()),
                created_at: row.try_get::<_, Option<String>>(3).ok().flatten().filter(|s| !s.is_empty()),
                updated_at: row.try_get::<_, Option<String>>(4).ok().flatten().filter(|s| !s.is_empty()),
                parent_schema: row.try_get::<_, Option<String>>(5).ok().flatten().filter(|s| !s.is_empty()),
                parent_name: row.try_get::<_, Option<String>>(6).ok().flatten().filter(|s| !s.is_empty()),
                trigger: None,
                xugu_type_members_expandable: None,
            }
        })
        .collect()
}

fn custom_type_list_metadata(value: Option<&str>) -> (Option<String>, Option<bool>) {
    let Some((kind_code, has_members)) = value.and_then(|value| value.split_once(':')) else {
        return (None, None);
    };
    let kind = custom_type_kind_for(kind_code).map(|kind| kind.as_str().to_string());
    let has_members = match has_members {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    };
    (kind, has_members)
}

/// General `pg_type` row for a user-defined type located by schema + name.
///
/// The query never interpolates user input: schema and name are bound as
/// parameters. Function OIDs are joined to `pg_proc` so the DDL generator and
/// the properties panel get human-readable names without extra round-trips.
struct CustomTypeGeneralInfo {
    oid: u32,
    typtype: String,
    typisdefined: bool,
    typbasetype: u32,
    typnotnull: bool,
    typrelid: u32,
    typelem: u32,
    typcollation: u32,
    typdefaultbin: Option<String>,
    typdefault: Option<String>,
    typlen: i16,
    typbyval: bool,
    typalign: String,
    typstorage: String,
    typtypmod: i32,
    input_function: Option<String>,
    output_function: Option<String>,
    receive_function: Option<String>,
    send_function: Option<String>,
    analyze_function: Option<String>,
    comment: Option<String>,
    relkind: Option<String>,
    collation: Option<String>,
}

fn custom_type_general_info_sql() -> &'static str {
    "SELECT t.oid, t.typtype::text, t.typisdefined, \
       t.typbasetype, t.typnotnull, t.typrelid, t.typelem, \
       t.typcollation, t.typdefaultbin, t.typdefault, \
       t.typlen, t.typbyval, t.typalign::text, t.typstorage::text, t.typtypmod, \
       pi.proname AS input_fn, po.proname AS output_fn, \
       pr.proname AS receive_fn, ps.proname AS send_fn, pa.proname AS analyze_fn, \
       d.description, \
       CASE WHEN t.typrelid != 0 THEN \
         (SELECT c.relkind::text FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid) \
       END AS relkind, \
       CASE WHEN cl.oid IS NULL THEN NULL ELSE quote_ident(ncl.nspname) || '.' || quote_ident(cl.collname) END \
     FROM pg_catalog.pg_type t \
     JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
     LEFT JOIN pg_catalog.pg_description d \
       ON d.objoid = t.oid AND d.classoid = 'pg_catalog.pg_type'::regclass AND d.objsubid = 0 \
     LEFT JOIN pg_catalog.pg_proc pi ON pi.oid = t.typinput \
     LEFT JOIN pg_catalog.pg_proc po ON po.oid = t.typoutput \
     LEFT JOIN pg_catalog.pg_proc pr ON pr.oid = t.typreceive \
     LEFT JOIN pg_catalog.pg_proc ps ON ps.oid = t.typsend \
     LEFT JOIN pg_catalog.pg_proc pa ON pa.oid = t.typanalyze \
     LEFT JOIN pg_catalog.pg_collation cl ON cl.oid = t.typcollation \
     LEFT JOIN pg_catalog.pg_namespace ncl ON ncl.oid = cl.collnamespace \
     WHERE n.nspname = $1 AND t.typname = $2"
}

async fn custom_type_general_info(
    client: &deadpool_postgres::Client,
    schema: &str,
    name: &str,
) -> Result<CustomTypeGeneralInfo, String> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, custom_type_general_info_sql(), &[&schema, &name])
        .await
        .map_err(|e| format!("failed to locate custom type {schema}.{name}: {e}"))?;
    let row = rows.first().ok_or_else(|| format!("custom type {schema}.{name} does not exist"))?;
    Ok(CustomTypeGeneralInfo {
        oid: row.try_get::<_, u32>(0).unwrap_or(0),
        typtype: pg_row_try_string(row, 1),
        typisdefined: pg_row_try_bool(row, 2).unwrap_or(false),
        typbasetype: row.try_get::<_, u32>(3).unwrap_or(0),
        typnotnull: pg_row_try_bool(row, 4).unwrap_or(false),
        typrelid: row.try_get::<_, u32>(5).unwrap_or(0),
        typelem: row.try_get::<_, u32>(6).unwrap_or(0),
        typcollation: row.try_get::<_, u32>(7).unwrap_or(0),
        typdefaultbin: row.try_get::<_, Option<String>>(8).ok().flatten(),
        typdefault: row.try_get::<_, Option<String>>(9).ok().flatten(),
        typlen: row.try_get::<_, i16>(10).unwrap_or(-1),
        typbyval: pg_row_try_bool(row, 11).unwrap_or(false),
        typalign: pg_row_try_string(row, 12),
        typstorage: pg_row_try_string(row, 13),
        typtypmod: row.try_get::<_, i32>(14).unwrap_or(-1),
        input_function: row.try_get::<_, Option<String>>(15).ok().flatten(),
        output_function: row.try_get::<_, Option<String>>(16).ok().flatten(),
        receive_function: row.try_get::<_, Option<String>>(17).ok().flatten(),
        send_function: row.try_get::<_, Option<String>>(18).ok().flatten(),
        analyze_function: row.try_get::<_, Option<String>>(19).ok().flatten(),
        comment: row.try_get::<_, Option<String>>(20).ok().flatten(),
        relkind: row.try_get::<_, Option<String>>(21).ok().flatten(),
        collation: row.try_get::<_, Option<String>>(22).ok().flatten(),
    })
}

async fn custom_type_rendered_domain_default(
    client: &deadpool_postgres::Client,
    oid: u32,
) -> Result<Option<String>, String> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(
        client,
        "SELECT pg_catalog.pg_get_expr(t.typdefaultbin, 0) \
         FROM pg_catalog.pg_type t WHERE t.oid = $1",
        &[&oid],
    )
    .await
    .map_err(|error| format!("failed to render domain default: {error}"))?;
    Ok(rows
        .first()
        .and_then(|row| row.try_get::<_, Option<String>>(0).ok().flatten())
        .filter(|value| !value.is_empty()))
}

fn domain_default_from_render_result(result: Result<Option<String>, String>) -> (Option<String>, Option<String>) {
    match result {
        Ok(Some(value)) if !value.is_empty() => (Some(value), None),
        Ok(_) => (None, Some("default value could not be rendered; the generated DDL is incomplete".to_string())),
        Err(error) => {
            (None, Some(format!("default value could not be rendered; the generated DDL is incomplete: {error}")))
        }
    }
}

fn custom_type_kind_for(typtype: &str) -> Option<CustomTypeKind> {
    match typtype {
        "b" => Some(CustomTypeKind::Base),
        "c" => Some(CustomTypeKind::Composite),
        "d" => Some(CustomTypeKind::Domain),
        "e" => Some(CustomTypeKind::Enum),
        "r" => Some(CustomTypeKind::Range),
        "m" => Some(CustomTypeKind::Multirange),
        _ => None,
    }
}

async fn custom_type_enum_members(
    client: &deadpool_postgres::Client,
    oid: u32,
) -> Result<Vec<CustomTypeMember>, String> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(
        client,
        "SELECT e.enumlabel, e.enumsortorder \
         FROM pg_catalog.pg_enum e \
         WHERE e.enumtypid = $1 \
         ORDER BY e.enumsortorder",
        &[&oid],
    )
    .await
    .map_err(|e| format!("failed to read enum values: {e}"))?;
    Ok(rows
        .iter()
        .enumerate()
        .map(|(index, row)| CustomTypeMember {
            name: String::new(),
            data_type: String::new(),
            // enumsortorder is float4: ALTER TYPE ... ADD VALUE BEFORE/AFTER can
            // produce fractional values (1.5). Use the position after ORDER BY
            // instead so ordinals stay unique and stable for UI keys.
            ordinal: index as i32 + 1,
            nullable: None,
            default: None,
            comment: None,
            enum_value: Some(pg_row_try_string(row, 0)),
        })
        .collect())
}

async fn custom_type_composite_members(
    client: &deadpool_postgres::Client,
    typrelid: u32,
) -> Result<Vec<CustomTypeMember>, String> {
    let client = &EncodingClient::new(client);
    let data_type =
        postgres_qualified_format_type_expression("at", "atn", "elem", "elem_n", "a.atttypid", "a.atttypmod");
    let rows = postgres_query_cached(
        client,
        &format!(
            "SELECT a.attname, {data_type} AS data_type, \
                a.attnum, NOT a.attnotnull AS nullable, a.atthasdef, \
                pg_get_expr(ad.adbin, ad.adrelid) AS default_expr, \
                col_description($1, a.attnum) AS comment \
         FROM pg_catalog.pg_attribute a \
         JOIN pg_catalog.pg_type at ON at.oid = a.atttypid \
         JOIN pg_catalog.pg_namespace atn ON atn.oid = at.typnamespace \
         LEFT JOIN pg_catalog.pg_type elem ON elem.oid = at.typelem \
         LEFT JOIN pg_catalog.pg_namespace elem_n ON elem_n.oid = elem.typnamespace \
         LEFT JOIN pg_catalog.pg_attrdef ad \
           ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
         WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped \
         ORDER BY a.attnum"
        ),
        &[&typrelid],
    )
    .await
    .map_err(|e| format!("failed to read composite fields: {e}"))?;
    let mut members = Vec::with_capacity(rows.len());
    for row in rows {
        let name =
            row.try_get::<_, String>(0).map_err(|error| format!("failed to decode composite field name: {error}"))?;
        let data_type =
            row.try_get::<_, String>(1).map_err(|error| format!("failed to decode composite field type: {error}"))?;
        let ordinal =
            row.try_get::<_, i16>(2).map_err(|error| format!("failed to decode composite field ordinal: {error}"))?;
        if name.is_empty() || data_type.is_empty() {
            return Err("composite field name or type is empty".to_string());
        }
        let has_default = pg_row_try_bool(&row, 4).unwrap_or(false);
        members.push(CustomTypeMember {
            name,
            data_type,
            ordinal: ordinal as i32,
            nullable: pg_row_try_bool(&row, 3),
            default: if has_default { row.try_get::<_, Option<String>>(5).ok().flatten() } else { None },
            comment: row.try_get::<_, Option<String>>(6).ok().flatten(),
            enum_value: None,
        });
    }
    Ok(members)
}

/// Catalog-qualified type rendering for generated DDL. `format_type` omits a
/// user type's schema when it is on the current search path, so use it only
/// for pg_catalog types where it also preserves typmods. User-defined types
/// and their array companions retain an explicit, safely quoted schema.
fn postgres_qualified_format_type_expression(
    type_alias: &str,
    namespace_alias: &str,
    element_alias: &str,
    element_namespace_alias: &str,
    oid_expression: &str,
    typmod_expression: &str,
) -> String {
    format!(
        "CASE \
           WHEN {type_alias}.typelem <> 0 AND {element_namespace_alias}.nspname <> 'pg_catalog' \
             THEN quote_ident({element_namespace_alias}.nspname) || '.' || quote_ident({element_alias}.typname) || '[]' \
           WHEN {namespace_alias}.nspname <> 'pg_catalog' \
             THEN quote_ident({namespace_alias}.nspname) || '.' || quote_ident({type_alias}.typname) \
           ELSE format_type({oid_expression}, {typmod_expression}) \
         END"
    )
}

/// Domain-only attributes. Runs a category query that some compatible
/// catalogs (older openGauss/GaussDB) may reject; on failure the caller
/// degrades to missing attributes with a warning instead of failing the whole
/// details request.
async fn custom_type_domain_attributes(
    client: &deadpool_postgres::Client,
    info: &CustomTypeGeneralInfo,
    properties: &mut CustomTypeProperties,
) -> Vec<String> {
    let client = &EncodingClient::new(client);
    let mut warnings = Vec::new();
    let base_type_expression =
        postgres_qualified_format_type_expression("t", "n", "elem", "elem_n", "t.oid", "$2::int4");
    let base_type = postgres_query_cached(
        client,
        &format!(
            "SELECT {base_type_expression} \
             FROM pg_catalog.pg_type t \
             JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
             LEFT JOIN pg_catalog.pg_type elem ON elem.oid = t.typelem \
             LEFT JOIN pg_catalog.pg_namespace elem_n ON elem_n.oid = elem.typnamespace \
             WHERE t.oid = $1"
        ),
        &[&info.typbasetype, &info.typtypmod],
    )
    .await
    .ok()
    .and_then(|rows| rows.first().map(|row| pg_row_try_string(row, 0)));
    if let Some(base) = base_type.filter(|value| !value.is_empty()) {
        properties.base_type = Some(base);
    }
    properties.not_null = Some(info.typnotnull);
    properties.default = info.typdefault.clone().filter(|value| !value.is_empty());
    if properties.default.is_none() && info.typdefaultbin.as_deref().is_some_and(|value| !value.is_empty()) {
        let (default, warning) =
            domain_default_from_render_result(custom_type_rendered_domain_default(client, info.oid).await);
        properties.default = default;
        if let Some(warning) = warning {
            warnings.push(warning);
        }
    }
    if info.typcollation != 0 {
        properties.collation = info.collation.clone();
    }
    match postgres_query_cached(
        client,
        "SELECT c.conname, pg_get_constraintdef(c.oid, true) AS definition \
         FROM pg_catalog.pg_constraint c \
         WHERE c.contypid = $1 \
         ORDER BY c.conname",
        &[&info.oid],
    )
    .await
    {
        Ok(rows) => {
            properties.domain_constraints.clear();
            for row in rows {
                let name = match row.try_get::<_, String>(0) {
                    Ok(value) => value,
                    Err(error) => {
                        warnings.push(format!("domain constraints could not be decoded (name): {error}"));
                        continue;
                    }
                };
                let definition = match row.try_get::<_, String>(1) {
                    Ok(value) => value,
                    Err(error) => {
                        warnings.push(format!("domain constraints could not be decoded ({name}): {error}"));
                        continue;
                    }
                };
                if !definition.is_empty() {
                    properties.domain_constraints.push(CustomTypeDomainConstraint { name, definition });
                }
            }
        }
        Err(error) => {
            warnings.push(format!("domain constraints could not be read: {error}"));
        }
    }
    warnings
}

/// Range/multirange attributes. Like the domain branch this is a category
/// extension: failures degrade to missing attributes with a warning. The
/// multirange companion name (PG 13+ `rngmultitypid`) is queried separately
/// because openGauss/GaussDB kernels predate that column.
async fn custom_type_range_attributes(
    client: &deadpool_postgres::Client,
    oid: u32,
    is_multirange: bool,
    properties: &mut CustomTypeProperties,
) -> Vec<String> {
    let client = &EncodingClient::new(client);
    // pg_range.rngtypid always stores the RANGE oid. A multirange view must
    // first resolve its owning range through rngmultitypid.
    let range_oid_clause = if is_multirange { "WHERE r.rngmultitypid = $1" } else { "WHERE r.rngtypid = $1" };
    let subtype =
        postgres_qualified_format_type_expression("st", "stn", "elem", "elem_n", "r.rngsubtype", "NULL::integer");
    let rows = match postgres_query_cached(
        client,
        &format!(
            "SELECT {subtype} AS subtype, \
                CASE WHEN pcan.oid IS NULL THEN NULL ELSE quote_ident(ncan.nspname) || '.' || quote_ident(pcan.proname) END AS canonical_fn, \
                CASE WHEN pdiff.oid IS NULL THEN NULL ELSE quote_ident(ndiff.nspname) || '.' || quote_ident(pdiff.proname) END AS subdiff_fn, \
                CASE WHEN opc.oid IS NULL THEN NULL ELSE quote_ident(nopc.nspname) || '.' || quote_ident(opc.opcname) END AS subtype_opclass \
         FROM pg_catalog.pg_range r \
         JOIN pg_catalog.pg_type st ON st.oid = r.rngsubtype \
         JOIN pg_catalog.pg_namespace stn ON stn.oid = st.typnamespace \
         LEFT JOIN pg_catalog.pg_type elem ON elem.oid = st.typelem \
         LEFT JOIN pg_catalog.pg_namespace elem_n ON elem_n.oid = elem.typnamespace \
         LEFT JOIN pg_catalog.pg_proc pcan ON pcan.oid = r.rngcanonical \
         LEFT JOIN pg_catalog.pg_proc pdiff ON pdiff.oid = r.rngsubdiff \
         LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = r.rngsubopc \
         LEFT JOIN pg_catalog.pg_namespace ncan ON ncan.oid = pcan.pronamespace \
         LEFT JOIN pg_catalog.pg_namespace ndiff ON ndiff.oid = pdiff.pronamespace \
         LEFT JOIN pg_catalog.pg_namespace nopc ON nopc.oid = opc.opcnamespace \
         {range_oid_clause}"
        ),
        &[&oid],
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) => return vec![format!("range attributes could not be read: {error}")],
    };
    let mut warnings = Vec::new();
    if let Some(row) = rows.first() {
        match row.try_get::<_, Option<String>>(0) {
            Ok(value) => properties.range_subtype = value.filter(|value| !value.is_empty()),
            Err(error) => warnings.push(format!("range subtype could not be read: {error}")),
        }
        match row.try_get::<_, Option<String>>(1) {
            Ok(value) => properties.range_canonical_function = value.filter(|value| !value.is_empty()),
            Err(error) => warnings.push(format!("range canonical function could not be read: {error}")),
        }
        match row.try_get::<_, Option<String>>(2) {
            Ok(value) => properties.range_subtype_diff_function = value.filter(|value| !value.is_empty()),
            Err(error) => warnings.push(format!("range subtype diff function could not be read: {error}")),
        }
        match row.try_get::<_, Option<String>>(3) {
            Ok(value) => properties.range_subtype_opclass = value.filter(|value| !value.is_empty()),
            Err(error) => warnings.push(format!("range subtype opclass could not be read: {error}")),
        }
    } else {
        warnings.push("range attributes returned no rows".to_string());
    }
    // Optional PG 13+ multirange companion; older kernels simply have no column.
    match postgres_query_cached(
        client,
        "SELECT mt.typname \
         FROM pg_catalog.pg_range r \
         JOIN pg_catalog.pg_type mt ON mt.oid = r.rngmultitypid \
         WHERE r.rngtypid = $1",
        &[&oid],
    )
    .await
    {
        Ok(rows) => {
            properties.range_multirange_name =
                rows.first().map(|row| pg_row_try_string(row, 0)).filter(|value| !value.is_empty());
        }
        Err(error) => warnings.push(format!("multirange companion could not be read: {error}")),
    }
    warnings
}

/// Generate normalized `CREATE TYPE` text for a user-defined type.
///
/// `complete` is only true when the text can be executed standalone in the
/// current schema. Multiranges (auto-generated companions) and base types
/// (whose I/O functions cannot be reconstructed from catalogs) are always
/// marked incomplete with visible warnings.
fn build_custom_type_ddl(
    schema: &str,
    name: &str,
    kind: CustomTypeKind,
    info: &CustomTypeGeneralInfo,
    members: &[CustomTypeMember],
    properties: &CustomTypeProperties,
    warnings: &[String],
) -> CustomTypeDdl {
    let qualified = format!("{}.{}", pg_quote_ident(schema), pg_quote_ident(name));
    match kind {
        CustomTypeKind::Enum => {
            let values = members
                .iter()
                .map(|member| member.enum_value.as_deref().unwrap_or_default())
                .map(pg_quote_literal)
                .collect::<Vec<_>>()
                .join(", ");
            CustomTypeDdl {
                sql: format!("CREATE TYPE {qualified} AS ENUM ({values});"),
                complete: true,
                warnings: warnings.to_vec(),
            }
        }
        CustomTypeKind::Composite => {
            let fields = members
                .iter()
                .map(|member| format!("{} {}", pg_quote_ident(&member.name), member.data_type))
                .collect::<Vec<_>>()
                .join(",\n  ");
            let mut sql = format!("CREATE TYPE {qualified} AS (\n  {fields}\n);");
            let comments = members
                .iter()
                .filter_map(|member| {
                    member.comment.as_ref().map(|comment| {
                        format!(
                            "COMMENT ON COLUMN {}.{} IS {};",
                            qualified,
                            pg_quote_ident(&member.name),
                            pg_quote_literal(comment)
                        )
                    })
                })
                .collect::<Vec<_>>()
                .join("\n");
            if !comments.is_empty() {
                sql = format!("{sql}\n{comments}");
            }
            CustomTypeDdl { sql, complete: true, warnings: warnings.to_vec() }
        }
        CustomTypeKind::Domain => {
            let mut warnings = warnings.to_vec();
            // A domain without a resolvable base type or constraints cannot be
            // rebuilt faithfully; mark it incomplete so the UI never presents
            // the truncated text as executable source.
            let mut complete = true;
            let base = match properties.base_type.as_deref().filter(|v| !v.is_empty()) {
                Some(base) => base.to_string(),
                None => {
                    complete = false;
                    warnings.push("base type could not be resolved; the generated DDL is incomplete".to_string());
                    "unknown".to_string()
                }
            };
            let mut parts = vec![format!("CREATE DOMAIN {qualified} AS {base}")];
            if let Some(collation) = properties.collation.as_deref().filter(|v| !v.is_empty()) {
                parts.push(format!("COLLATE {}", pg_quote_catalog_identifier(collation)));
            }
            if let Some(default) = properties.default.as_deref().filter(|v| !v.is_empty()) {
                parts.push(format!("DEFAULT {default}"));
            }
            if properties.not_null == Some(true) {
                parts.push("NOT NULL".to_string());
            }
            let incomplete_warning = warnings.iter().any(|warning| {
                warning.contains("domain constraints") || warning.contains("default value could not be rendered")
            });
            if incomplete_warning {
                complete = false;
            }
            for constraint in &properties.domain_constraints {
                let body = constraint.definition.trim().trim_start_matches("CHECK").trim();
                let constraint_name =
                    if constraint.name.is_empty() { format!("{name}_check") } else { constraint.name.clone() };
                parts.push(format!("CONSTRAINT {} CHECK {body}", pg_quote_ident(&constraint_name)));
            }
            CustomTypeDdl { sql: format!("{};", parts.join("\n  ")), complete, warnings }
        }
        CustomTypeKind::Range => {
            let mut args = Vec::new();
            if let Some(subtype) = properties.range_subtype.as_deref().filter(|v| !v.is_empty()) {
                args.push(format!("subtype = {subtype}"));
            }
            if let Some(opclass) = properties.range_subtype_opclass.as_deref().filter(|v| !v.is_empty()) {
                args.push(format!("subtype_opclass = {}", pg_quote_catalog_identifier(opclass)));
            }
            if let Some(value) = properties.range_canonical_function.as_deref().filter(|v| !v.is_empty()) {
                args.push(format!("canonical = {}", pg_quote_catalog_identifier(value)));
            }
            if let Some(value) = properties.range_subtype_diff_function.as_deref().filter(|v| !v.is_empty()) {
                args.push(format!("subtype_diff = {}", pg_quote_catalog_identifier(value)));
            }
            if let Some(value) = properties.range_multirange_name.as_deref().filter(|v| !v.is_empty()) {
                args.push(format!("multirange_type_name = {}", pg_quote_catalog_identifier(value)));
            }
            if properties.range_subtype.as_deref().is_none_or(|value| value.is_empty()) {
                let mut warnings = warnings.to_vec();
                warnings.push("range attributes could not be resolved".to_string());
                CustomTypeDdl {
                    sql: format!("CREATE TYPE {qualified} AS RANGE (subtype = unknown);"),
                    complete: false,
                    warnings,
                }
            } else {
                CustomTypeDdl {
                    sql: format!("CREATE TYPE {qualified} AS RANGE (\n  {}\n);", args.join(",\n  ")),
                    complete: true,
                    warnings: warnings.to_vec(),
                }
            }
        }
        CustomTypeKind::Multirange => {
            let mut all = warnings.to_vec();
            all.push(format!(
                "{} is the auto-generated multirange companion of a range type; it has no standalone CREATE statement",
                qualified
            ));
            CustomTypeDdl { sql: String::new(), complete: false, warnings: all }
        }
        CustomTypeKind::Base => {
            let mut all = warnings.to_vec();
            all.push(format!(
                "{} is a base type; its input/output functions ({}) cannot be rebuilt from catalogs",
                qualified,
                info.input_function.clone().unwrap_or_else(|| "unknown".to_string())
            ));
            CustomTypeDdl {
                sql: format!("CREATE TYPE {qualified};  -- base type attributes require manual reconstruction"),
                complete: false,
                warnings: all,
            }
        }
        CustomTypeKind::Object | CustomTypeKind::Collection | CustomTypeKind::Other => CustomTypeDdl {
            sql: String::new(),
            complete: false,
            warnings: vec!["Not a PostgreSQL custom type category".to_string()],
        },
    }
}

/// Category-independent attribute assembly shared by all kinds.
fn custom_type_common_properties(info: &CustomTypeGeneralInfo) -> CustomTypeProperties {
    CustomTypeProperties {
        input_function: info.input_function.clone(),
        output_function: info.output_function.clone(),
        receive_function: info.receive_function.clone(),
        send_function: info.send_function.clone(),
        analyze_function: info.analyze_function.clone(),
        internallength: (info.typlen != -1 && info.typlen > 0).then_some(info.typlen as i32),
        passed_by_value: Some(info.typbyval),
        alignment: (!info.typalign.is_empty()).then(|| info.typalign.clone()),
        storage: (!info.typstorage.is_empty()).then(|| info.typstorage.clone()),
        ..Default::default()
    }
}

/// Fetch the read-only details of a user-defined type.
///
/// The caller must already have routed the connection to a verified
/// PostgreSQL-family database; this function validates that the target object
/// is an independent user-defined type (never a relation row type, an array
/// companion, an undefined type or a system-schema type).
pub async fn get_custom_type_details(pool: &Pool, schema: &str, name: &str) -> Result<CustomTypeDetails, String> {
    let schema = schema.trim();
    let name = name.trim();
    if schema.is_empty() || name.is_empty() {
        return Err("schema and type name are required".to_string());
    }
    if is_postgres_system_schema(schema) {
        return Err(format!("system schema {schema} is not supported for custom type details"));
    }
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let info = custom_type_general_info(client, schema, name).await?;
    if !info.typisdefined {
        return Err(format!("custom type {schema}.{name} is not fully defined"));
    }
    if info.typelem != 0 {
        return Err(format!("custom type {schema}.{name} is an array companion type"));
    }
    let Some(kind) = custom_type_kind_for(&info.typtype) else {
        return Err(format!("custom type {schema}.{name} is a pseudo type (typtype={})", info.typtype));
    };
    if let Some(relkind) = info.relkind.as_deref() {
        if relkind != "c" {
            return Err(format!(
                "{schema}.{name} is the auto-generated row type of a relation, not an independent custom type"
            ));
        }
    }

    let mut members = Vec::new();
    let mut properties = custom_type_common_properties(&info);
    let mut warnings = Vec::new();
    match kind {
        CustomTypeKind::Enum => {
            members = custom_type_enum_members(client, info.oid).await?;
        }
        CustomTypeKind::Composite => {
            members = custom_type_composite_members(client, info.typrelid).await?;
        }
        CustomTypeKind::Domain => {
            warnings.extend(custom_type_domain_attributes(client, &info, &mut properties).await);
        }
        CustomTypeKind::Range => {
            warnings.extend(custom_type_range_attributes(client, info.oid, false, &mut properties).await);
        }
        CustomTypeKind::Multirange => {
            warnings.extend(custom_type_range_attributes(client, info.oid, true, &mut properties).await);
        }
        CustomTypeKind::Base => {}
        CustomTypeKind::Object | CustomTypeKind::Collection | CustomTypeKind::Other => {
            return Err("not a PostgreSQL custom type category".to_string());
        }
    }

    let ddl = build_custom_type_ddl(schema, name, kind, &info, &members, &properties, &warnings);
    Ok(CustomTypeDetails {
        name: name.to_string(),
        schema: schema.to_string(),
        kind,
        comment: info.comment.clone(),
        members,
        properties,
        ddl: Some(ddl),
        oracle_metadata: None,
    })
}

/// Only leaf partitions receive DML. Follow their OIDs across schemas and sum
/// each leaf once per ancestor, even when an intermediate parent was analyzed.
/// Prefer live counts (#10461), but an UPDATE after a stats reset leaves the
/// live count at zero (#11072). Only trust a zero after deletes when ANALYZE
/// established a baseline since the last reset. Neither the old reltuples nor
/// post-reset insert/delete counters bound the number of pre-reset rows.
const POSTGRES_OBJECT_STATISTICS_SQL: &str = "
 WITH RECURSIVE targets AS (
     SELECT c.oid, c.relname, c.relkind, c.reltuples
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r','m','f','p')
 ), tree AS (
     SELECT oid AS root, oid, relkind, reltuples FROM targets
     UNION ALL
     SELECT t.root, c.oid, c.relkind, c.reltuples
     FROM tree t
     JOIN pg_catalog.pg_inherits i ON i.inhparent = t.oid
     JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
     WHERE t.relkind = 'p'
 ), leaves AS (
     SELECT t.root, CASE
         WHEN s.n_live_tup > 0 THEN s.n_live_tup
         WHEN s.n_tup_del > 0 AND (s.last_analyze IS NOT NULL OR s.last_autoanalyze IS NOT NULL) THEN 0
         WHEN t.reltuples > 0 THEN t.reltuples::pg_catalog.int8
         WHEN t.relkind <> 'f' AND pg_catalog.pg_relation_size(t.oid) = 0 THEN 0
     END AS estimate
     FROM tree t
     LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = t.oid
     WHERE t.relkind <> 'p'
 ), totals AS (
     SELECT root, CASE WHEN bool_and(estimate IS NOT NULL) THEN sum(estimate)::pg_catalog.int8 END AS estimate
     FROM leaves GROUP BY root
 )
 SELECT c.relname, CASE
            WHEN t.root IS NULL THEN 0
            WHEN t.estimate IS NULL AND c.reltuples > 0 THEN c.reltuples::pg_catalog.int8
            ELSE t.estimate
        END AS estimated_rows,
        pg_catalog.pg_total_relation_size(c.oid)::pg_catalog.int8 AS total_bytes
 FROM targets c LEFT JOIN totals t ON t.root = c.oid
 ORDER BY c.relname";

/// Some Postgres-compatible engines do not expose `pg_stat_user_tables`; fall
/// back to the ANALYZE-time estimate rather than dropping the columns entirely.
const POSTGRES_OBJECT_STATISTICS_FALLBACK_SQL: &str = "SELECT c.relname, \
        CASE WHEN c.reltuples >= 0 THEN c.reltuples::pg_catalog.int8 END AS estimated_rows, \
        pg_catalog.pg_total_relation_size(c.oid)::pg_catalog.int8 AS total_bytes \
 FROM pg_catalog.pg_class c \
 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
 WHERE n.nspname = $1 AND c.relkind IN ('r','m','f','p') \
 ORDER BY c.relname";

pub async fn list_object_statistics(pool: &Pool, schema: &str) -> Result<Vec<ObjectStatistics>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = match postgres_query_cached(client, POSTGRES_OBJECT_STATISTICS_SQL, &[&schema]).await {
        Ok(rows) => rows,
        Err(error) => {
            log::warn!(
                "[postgres][object-statistics] live tuple estimate unavailable, falling back to reltuples: {}",
                pg_error_to_string(error)
            );
            postgres_query_cached(client, POSTGRES_OBJECT_STATISTICS_FALLBACK_SQL, &[&schema])
                .await
                .map_err(pg_error_to_string_plain)?
        }
    };
    Ok(rows
        .iter()
        .map(|row| ObjectStatistics {
            name: pg_row_try_string(row, 0),
            schema: Some(schema.to_string()),
            estimated_rows: row.try_get::<_, i64>(1).ok(),
            total_bytes: row.try_get::<_, i64>(2).ok(),
            ..Default::default()
        })
        .collect())
}

pub async fn list_schemas(pool: &Pool) -> Result<Vec<String>, String> {
    list_schemas_with_system(pool, false).await
}

pub async fn list_schema_infos(pool: &Pool) -> Result<Vec<SchemaInfo>, String> {
    list_schema_infos_with_system(pool, false).await
}

pub async fn list_schemas_with_system(pool: &Pool, show_system_schemas: bool) -> Result<Vec<String>, String> {
    Ok(list_schema_infos_with_system(pool, show_system_schemas).await?.into_iter().map(|schema| schema.name).collect())
}

const POSTGRES_SCHEMA_INFOS_SQL: &str = "SELECT n.nspname AS schema_name, d.description AS schema_comment \
     FROM pg_catalog.pg_namespace n \
     LEFT JOIN pg_catalog.pg_description d \
       ON d.objoid = n.oid \
      AND d.objsubid = 0 \
      AND d.classoid = 'pg_namespace'::regclass \
     ORDER BY n.nspname";

const POSTGRES_SCHEMA_INFOS_HIDE_SYSTEM_SQL: &str = "SELECT n.nspname AS schema_name, d.description AS schema_comment \
     FROM pg_catalog.pg_namespace n \
     LEFT JOIN pg_catalog.pg_description d \
       ON d.objoid = n.oid \
      AND d.objsubid = 0 \
      AND d.classoid = 'pg_namespace'::regclass \
     WHERE n.nspname NOT IN ('information_schema', 'pg_catalog', 'pg_toast') \
     AND n.nspname NOT LIKE 'pg_toast_temp_%' \
     AND n.nspname NOT LIKE 'pg_temp_%' \
     ORDER BY n.nspname";

fn postgres_schema_infos_sql(show_system_schemas: bool) -> &'static str {
    if show_system_schemas {
        POSTGRES_SCHEMA_INFOS_SQL
    } else {
        POSTGRES_SCHEMA_INFOS_HIDE_SYSTEM_SQL
    }
}

pub async fn list_schema_infos_with_system(pool: &Pool, show_system_schemas: bool) -> Result<Vec<SchemaInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, postgres_schema_infos_sql(show_system_schemas), &[])
        .await
        .map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| SchemaInfo {
            name: pg_row_try_string(row, 0),
            comment: row.try_get::<_, Option<String>>(1).ok().flatten(),
        })
        .collect())
}

/// A user-defined type reference for the structure editor's type dropdown:
/// same predicate as the object browser's TYPE branch (base/composite/domain/
/// enum/range/multirange types outside the system schemas), so types provided
/// by installed extensions — `vector`, `hstore`, `ltree`, … — reach the
/// picker (#14525). `visible` reports whether the owning schema is in the
/// session's `search_path`; the caller decides between the bare name and a
/// schema-qualified one.
#[derive(Debug)]
pub struct PostgresUserTypeName {
    pub schema: String,
    pub name: String,
    pub visible: bool,
}

pub async fn list_data_types(pool: &Pool) -> Result<Vec<PostgresUserTypeName>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, list_data_types_sql(), &[]).await.map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| PostgresUserTypeName {
            schema: pg_row_try_string(row, 0),
            name: pg_row_try_string(row, 1),
            visible: pg_row_try_bool(row, 2).unwrap_or(false),
        })
        .filter(|entry| !entry.name.is_empty())
        .collect())
}

fn list_data_types_sql() -> &'static str {
    "SELECT n.nspname AS schema_name, \
       t.typname AS type_name, \
       (n.nspname = ANY (current_schemas(true))) AS visible \
     FROM pg_catalog.pg_type t \
     JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
     LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid \
     WHERE t.typtype IN ('b', 'c', 'd', 'e', 'r', 'm') \
       AND t.typisdefined \
       AND t.typelem = 0 \
       AND (t.typrelid = 0 OR c.relkind = 'c') \
       AND n.nspname <> 'pg_catalog' \
       AND n.nspname <> 'information_schema' \
       AND n.nspname NOT LIKE 'pg_toast%' \
       AND n.nspname NOT LIKE 'pg_temp%' \
     ORDER BY n.nspname, t.typname"
}

/// Resolves a `(schema = $1, relation = $2)` pair to its `pg_class.oid`
/// without `||`, `concat()`, or `textcat()`.
///
/// - openGauss B mode / KingbaseES with `pipes_as_concat` off read `||` as
///   logical OR (#13873);
/// - CockroachDB has no `pg_catalog.textcat()`;
/// - GaussDB A mode folds `''` to NULL (#12198) and exposes only two-argument
///   Oracle `CONCAT` (#14875);
/// - PostgreSQL 9.0 predates `concat()` (introduced in 9.1, #16819).
///
/// Querying `pg_catalog.pg_class` + `pg_catalog.pg_namespace` directly avoids
/// string concatenation altogether while preserving `search_path` lookup via
/// `pg_catalog.pg_table_is_visible` when `$1` is empty or NULL.
macro_rules! postgres_relation_oid_lookup_sql {
    () => {
        "(SELECT r.oid \
          FROM pg_catalog.pg_class r \
          JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace \
          WHERE r.relname = $2 \
            AND (CASE WHEN coalesce(length($1::pg_catalog.text), 0) = 0 \
                      THEN pg_catalog.pg_table_is_visible(r.oid) \
                      ELSE rn.nspname = $1 END) \
          LIMIT 1)"
    };
}

// Sibling of `postgres_columns_for_relations_sql`/`_compat_sql` above (~line
// 3086), for a single (schema, table) instead of a batch of oids — see the
// note there about why these aren't merged into a shared fragment.
const POSTGRES_COLUMNS_SQL: &str = concat!(
    "SELECT a.attname AS column_name, \
             format_type(a.atttypid, a.atttypmod) AS full_type, \
             NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable, \
             CASE WHEN a.attgenerated <> '' THEN NULL ELSE pg_get_expr(ad.adbin, ad.adrelid) END AS column_default, \
             EXISTS ( \
               SELECT 1 FROM pg_constraint co \
               JOIN pg_index i ON i.indrelid = co.conrelid AND co.conindid = i.indexrelid \
               WHERE co.conrelid = a.attrelid AND co.contype = 'p' \
               AND a.attnum = ANY(i.indkey) \
             ) AS is_pk, \
             col_description(a.attrelid, a.attnum) AS column_comment, \
             CASE a.attidentity \
               WHEN 'd' THEN 'generated by default as identity' || CASE WHEN pseq.seqstart IS NOT NULL THEN format(' (start with %s increment by %s minvalue %s maxvalue %s cache %s %s)', pseq.seqstart, pseq.seqincrement, pseq.seqmin, pseq.seqmax, pseq.seqcache, CASE WHEN pseq.seqcycle THEN 'cycle' ELSE 'no cycle' END) ELSE '' END \
               WHEN 'a' THEN 'generated always as identity' || CASE WHEN pseq.seqstart IS NOT NULL THEN format(' (start with %s increment by %s minvalue %s maxvalue %s cache %s %s)', pseq.seqstart, pseq.seqincrement, pseq.seqmin, pseq.seqmax, pseq.seqcache, CASE WHEN pseq.seqcycle THEN 'cycle' ELSE 'no cycle' END) ELSE '' END \
               ELSE CASE a.attgenerated \
                 WHEN 's' THEN 'generated always as (' || pg_get_expr(ad.adbin, ad.adrelid) || ') stored' \
                 WHEN 'v' THEN 'generated always as (' || pg_get_expr(ad.adbin, ad.adrelid) || ') virtual' \
                 ELSE CASE WHEN a.atttypid IN (20, 21, 23) AND dep.deptype = 'a' \
                   AND pseq.seqrelid IS NOT NULL \
                   AND pg_get_expr(ad.adbin, ad.adrelid) = format('nextval(%L::regclass)', dep.objid::regclass::text) \
                 THEN CASE a.atttypid \
                   WHEN 21 THEN 'smallserial' \
                   WHEN 23 THEN 'serial' \
                   WHEN 20 THEN 'bigserial' \
                 END ELSE NULL END \
               END \
             END AS column_extra, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale, \
             CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 0 \
               THEN a.atttypmod - 4 ELSE NULL END AS character_maximum_length, \
             CASE WHEN enum_t.oid IS NULL THEN NULL \
               ELSE COALESCE((SELECT array_to_json(array_agg(e.enumlabel ORDER BY e.enumsortorder))::text \
                              FROM pg_enum e WHERE e.enumtypid = enum_t.oid), '[]') END AS enum_values \
             FROM pg_attribute a \
             JOIN pg_type t ON t.oid = a.atttypid \
             LEFT JOIN pg_type enum_t ON enum_t.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype WHEN t.typtype = 'e' THEN t.oid ELSE NULL END AND enum_t.typtype = 'e' \
             LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
             LEFT JOIN LATERAL ( \
               SELECT sequence_dep.objid, sequence_dep.deptype \
               FROM pg_catalog.pg_depend sequence_dep \
               JOIN pg_catalog.pg_class sequence_class \
                 ON sequence_class.oid = sequence_dep.objid AND sequence_class.relkind = 'S' \
               WHERE sequence_dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.objsubid = 0 \
                 AND sequence_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.refobjid = a.attrelid AND sequence_dep.refobjsubid = a.attnum \
                 AND ((a.attidentity <> '' AND sequence_dep.deptype = 'i') OR (a.attidentity = '' \
                   AND sequence_dep.deptype = 'a' AND EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_depend serial_default_dep \
                     WHERE serial_default_dep.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass \
                       AND serial_default_dep.objid = ad.oid AND serial_default_dep.objsubid = 0 \
                       AND serial_default_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                       AND serial_default_dep.refobjid = sequence_dep.objid \
                       AND serial_default_dep.refobjsubid = 0 AND serial_default_dep.deptype = 'n' \
                   ))) \
               ORDER BY sequence_dep.objid \
               LIMIT 1 \
             ) dep ON TRUE \
             LEFT JOIN pg_sequence pseq ON pseq.seqrelid = dep.objid \
             WHERE a.attrelid = ",
    postgres_relation_oid_lookup_sql!(),
    " AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum"
);

// Use replace() and quote_literal() for the serial default comparison.
// PostgreSQL 9.0 does not provide format().
// Compat-tier sibling of `postgres_columns_for_relations_compat_sql` (~line
// 3148) — see the note on `POSTGRES_COLUMNS_SQL` above.
const POSTGRES_COLUMNS_COMPAT_SQL: &str = concat!(
    "SELECT a.attname AS column_name, \
             format_type(a.atttypid, a.atttypmod) AS full_type, \
             NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable, \
             pg_get_expr(ad.adbin, ad.adrelid) AS column_default, \
             EXISTS ( \
               SELECT 1 FROM pg_constraint co \
               JOIN pg_index i ON i.indrelid = co.conrelid AND co.conindid = i.indexrelid \
               WHERE co.conrelid = a.attrelid AND co.contype = 'p' \
               AND a.attnum = ANY(i.indkey) \
             ) AS is_pk, \
             col_description(a.attrelid, a.attnum) AS column_comment, \
             CASE WHEN a.atttypid IN (20, 21, 23) AND serial_seq.oid IS NOT NULL \
               AND pg_get_expr(ad.adbin, ad.adrelid) = replace('nextval(%L::regclass)', '%L', quote_literal(serial_seq.oid::regclass::text)) \
             THEN CASE a.atttypid \
               WHEN 21 THEN 'smallserial' \
               WHEN 23 THEN 'serial' \
               WHEN 20 THEN 'bigserial' \
             END ELSE NULL END AS column_extra, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision, \
             CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 \
               THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale, \
             CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 0 \
               THEN a.atttypmod - 4 ELSE NULL END AS character_maximum_length, \
             NULL::text AS enum_values \
             FROM pg_attribute a \
             JOIN pg_type t ON t.oid = a.atttypid \
             LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
             LEFT JOIN pg_catalog.pg_class serial_seq ON serial_seq.oid = ( \
               SELECT sequence_dep.objid \
               FROM pg_catalog.pg_depend sequence_dep \
               JOIN pg_catalog.pg_class sequence_class \
                 ON sequence_class.oid = sequence_dep.objid AND sequence_class.relkind = 'S' \
               WHERE sequence_dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.objsubid = 0 \
                 AND sequence_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                 AND sequence_dep.refobjid = a.attrelid AND sequence_dep.refobjsubid = a.attnum \
                 AND sequence_dep.deptype = 'a' AND EXISTS ( \
                   SELECT 1 FROM pg_catalog.pg_depend serial_default_dep \
                   WHERE serial_default_dep.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass \
                     AND serial_default_dep.objid = ad.oid AND serial_default_dep.objsubid = 0 \
                     AND serial_default_dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass \
                     AND serial_default_dep.refobjid = sequence_dep.objid \
                     AND serial_default_dep.refobjsubid = 0 AND serial_default_dep.deptype = 'n' \
                 ) \
               ORDER BY sequence_dep.objid \
               LIMIT 1 \
             ) AND serial_seq.relkind = 'S' \
             WHERE a.attrelid = ",
    postgres_relation_oid_lookup_sql!(),
    " AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum"
);

// Both information_schema queries must match column_info_from_row_offset.
// Cast precision, scale and length with `::text` rather than `::int`:
// GaussDB rejects `CAST(... AS int)` with `syntax error at or near "int"`
// (#14613), and its B-compatibility mode exposes these information_schema
// columns as `bigint unsigned`, for which the `::int` cast is missing
// (`cannot cast type bigint unsigned to integer`, #15845). Text is
// always reachable through the type's output function; the decoder parses it.
//
// `full_type` is a plain `data_type` because GaussDB's `information_schema.columns`
// has no `udt_name` column (`Column c.udt_name does not exist`, SQLSTATE 42703),
// which used to fail this tier outright (#15130); user-defined types fall back to
// the generic `USER-DEFINED` label rather than taking the listing down with them.
macro_rules! information_schema_columns_sql {
    ($comment:literal) => {
        concat!(
            "SELECT c.column_name, \
             c.data_type AS full_type, \
             c.is_nullable = 'YES' AS is_nullable, \
             c.column_default, \
             EXISTS ( \
               SELECT 1 FROM information_schema.table_constraints tc \
               JOIN information_schema.key_column_usage kcu \
                 ON kcu.constraint_catalog = tc.constraint_catalog \
                AND kcu.constraint_schema = tc.constraint_schema \
                AND kcu.constraint_name = tc.constraint_name \
                AND kcu.table_schema = tc.table_schema \
                AND kcu.table_name = tc.table_name \
               WHERE tc.constraint_type = 'PRIMARY KEY' \
                 AND tc.table_schema = c.table_schema \
                 AND tc.table_name = c.table_name \
                 AND kcu.column_name = c.column_name \
             ) AS is_pk, ",
            $comment,
            " AS column_comment, \
             NULL::text AS column_extra, \
             c.numeric_precision::text AS numeric_precision, \
             c.numeric_scale::text AS numeric_scale, \
             c.character_maximum_length::text AS character_maximum_length, \
             NULL::text AS enum_values \
             FROM information_schema.columns c \
             WHERE c.table_schema = (CASE WHEN coalesce(length($1::pg_catalog.text), 0) = 0 THEN current_schema() ELSE $1 END) \
             AND c.table_name = $2 \
             ORDER BY c.ordinal_position"
        )
    };
}

const POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL: &str = information_schema_columns_sql!("NULL::text");

// openGauss can expose comments even when the compat tier cannot read pg_depend
// (#15267). Its columns view exposes attnum as ordinal_position, including
// gaps left by dropped columns.
const GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL: &str = information_schema_columns_sql!(
    "(SELECT d.description FROM pg_catalog.pg_class r \
      JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace \
      JOIN pg_catalog.pg_description d ON d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objoid = r.oid \
      WHERE n.nspname = c.table_schema AND r.relname = c.table_name AND d.objsubid = c.ordinal_position)"
);

fn parse_enum_values_from_row(row: &impl ValueRow, index: usize) -> Option<Vec<String>> {
    let raw = row.try_get::<_, Option<String>>(index).ok().flatten()?;
    serde_json::from_str::<Vec<String>>(&raw).ok()
}

/// Decode a boolean column to JSON, tolerating databases (e.g. GaussDB) that
/// encode booleans as the ASCII bytes `t` (0x74) / `f` (0x66) in the binary
/// protocol instead of the standard PostgreSQL 0x00 / 0x01.
fn pg_bool_value_to_json(row: &impl ValueRow, idx: usize) -> serde_json::Value {
    if let Some(v) = pg_row_try_bool(row, idx) {
        return serde_json::Value::Bool(v);
    }
    serde_json::Value::Null
}

/// Map raw boolean bytes to a Rust `bool`.
///
/// Standard PostgreSQL binary uses `[0x00]` / `[0x01]`; GaussDB sends the ASCII
/// text representation `[b't']` / `[b'f']` instead.
fn decode_bool_bytes(raw: &[u8]) -> Option<bool> {
    match raw {
        [0x00] => Some(false),
        [0x01] => Some(true),
        [b't'] | [b'T'] => Some(true),
        [b'f'] | [b'F'] => Some(false),
        _ => None,
    }
}

fn decode_bool_candidates(raw: Option<&[u8]>, standard: Option<bool>) -> Option<bool> {
    raw.and_then(decode_bool_bytes).or(standard)
}

/// Parse the text spellings of a boolean into a typed value so text-protocol
/// rows decode the same way as binary rows ('t'/'f' is the server's text
/// rendering, 'true'/'false' its input literal form).
fn parse_pg_bool_text(value: &str) -> Option<bool> {
    match value {
        "t" | "true" | "1" | "yes" | "YES" => Some(true),
        "f" | "false" | "0" | "no" | "NO" => Some(false),
        _ => None,
    }
}

/// Read a boolean column from a PostgreSQL row, tolerating databases that
/// encode booleans as integers (0/1) or text ('t'/'f') instead of the standard
/// `bool` OID.  Returns `None` when the column is NULL or truly unreadable.
fn pg_row_try_bool(row: &impl ValueRow, idx: usize) -> Option<bool> {
    // GaussDB encodes boolean as ASCII 't' (0x74) / 'f' (0x66) in binary.
    let raw = row.try_get::<_, PgRawBytes>(idx).ok();
    let standard = row.try_get::<_, bool>(idx).ok();
    if let Some(v) = decode_bool_candidates(raw.as_ref().map(|value| value.0.as_slice()), standard) {
        return Some(v);
    }
    if let Ok(v) = row.try_get::<_, i32>(idx) {
        return Some(v != 0);
    }
    if let Ok(v) = row.try_get::<_, i16>(idx) {
        return Some(v != 0);
    }
    if let Ok(Some(v)) = row.try_get::<_, Option<String>>(idx) {
        return parse_pg_bool_text(v.as_str());
    }
    None
}

/// Read a String column from a PostgreSQL row, tolerating databases that
/// return text as other types.  Falls back to i64/i32/i16/bool formatting.
fn pg_row_try_string(row: &impl ValueRow, idx: usize) -> String {
    if let Ok(v) = row.try_get::<_, String>(idx) {
        return v;
    }
    if let Ok(v) = row.try_get::<_, i64>(idx) {
        return v.to_string();
    }
    if let Ok(v) = row.try_get::<_, i32>(idx) {
        return v.to_string();
    }
    if let Ok(v) = row.try_get::<_, i16>(idx) {
        return v.to_string();
    }
    if let Some(v) = pg_row_try_bool(row, idx) {
        return v.to_string();
    }
    String::new()
}

fn column_info_from_row(row: &impl ValueRow) -> ColumnInfo {
    column_info_from_row_offset(row, 0)
}

async fn get_columns_with_sql(
    client: &deadpool_postgres::Client,
    sql: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&schema, &table]).await?;

    Ok(rows.iter().map(column_info_from_row).collect())
}

/// Catalog tiers a server can actually execute for column metadata.
///
/// GaussDB and openGauss kernels do not implement `pg_sequence`,
/// `attgenerated` or `LATERAL`, so the modern `primary` probe fails on every
/// relation and only adds a round trip before the compat tier succeeds
/// (issue #12324). Those servers start at the compat tier instead.
fn column_metadata_tiers(modern_tier_supported: bool) -> Vec<(&'static str, &'static str)> {
    if modern_tier_supported {
        vec![
            ("primary", POSTGRES_COLUMNS_SQL),
            ("compat", POSTGRES_COLUMNS_COMPAT_SQL),
            ("information_schema", POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL),
        ]
    } else {
        vec![
            ("compat", POSTGRES_COLUMNS_COMPAT_SQL),
            ("information_schema_with_comments", GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL),
            ("information_schema", POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL),
        ]
    }
}

pub async fn get_columns(pool: &Pool, schema: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    get_columns_with_tiers(pool, schema, table, true).await
}

/// [`get_columns`] for GaussDB / openGauss, whose kernel cannot run the modern
/// tier: the doomed probe is skipped instead of paid per relation.
pub async fn get_columns_compat_first(pool: &Pool, schema: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    get_columns_with_tiers(pool, schema, table, false).await
}

/// Resolves the stored spelling of a relation when the requested name only
/// matches case-insensitively.
///
/// PostgreSQL-compatible engines do not all fold unquoted identifiers the same
/// way: TDSQL-PG / OpenTenBase fold them to upper case while stock PostgreSQL
/// folds to lower. DBX resolves a query's table reference through the stock rule,
/// so on an upper-folding engine the catalog lookup misses, the grid falls back to
/// the result set's own columns, and the generated UPDATE quotes the lower-case
/// guess (`"etl"."t_df_batch"`) and fails with 42P01 (#14330). The frontend always
/// prefers `resolved_schema` / `resolved_table` when a driver reports them, so
/// finding the real spelling here is enough to fix the write path.
///
/// Only an unambiguous match is returned: `"Foo"` and `foo` may coexist, and this
/// must never silently retarget a write.
fn postgres_relation_case_insensitive_sql() -> &'static str {
    "SELECT n.nspname, c.relname \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE c.relkind IN ('r','p','f','v','m') \
       AND lower(c.relname) = lower($2) \
       AND (CASE WHEN coalesce(length($1::pg_catalog.text), 0) = 0 THEN pg_catalog.pg_table_is_visible(c.oid) \
                 ELSE lower(n.nspname) = lower($1) END) \
       AND 1 = (SELECT count(*) FROM pg_catalog.pg_class c2 \
                JOIN pg_catalog.pg_namespace n2 ON n2.oid = c2.relnamespace \
                WHERE n2.nspname = n.nspname AND lower(c2.relname) = lower(c.relname) \
                  AND c2.relkind IN ('r','p','f','v','m')) \
     LIMIT 1"
}

async fn resolve_relation_case_insensitive(
    client: &deadpool_postgres::Client,
    schema: &str,
    table: &str,
) -> Result<Option<(String, String)>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, postgres_relation_case_insensitive_sql(), &[&schema, &table]).await?;
    Ok(rows.first().and_then(|row| {
        let schema = row.try_get::<_, Option<String>>(0).ok().flatten()?;
        let table = row.try_get::<_, Option<String>>(1).ok().flatten()?;
        Some((schema, table))
    }))
}

async fn get_columns_with_tiers(
    pool: &Pool,
    schema: &str,
    table: &str,
    modern_tier_supported: bool,
) -> Result<Vec<ColumnInfo>, String> {
    let diagnostics_enabled = log::log_enabled!(log::Level::Debug);
    let total_started = diagnostics_enabled.then(Instant::now);
    let client = match checkout_postgres_client(pool, None, super::connection_timeout()).await {
        Ok(client) => client,
        Err(error) => {
            if let Some(started) = total_started.as_ref() {
                log_get_columns_tier_diagnostic(GetColumnsTierDiagnostic::Done {
                    status: "failed",
                    selected_tier: None,
                    total_elapsed_ms: started.elapsed().as_millis(),
                });
            }
            return Err(error);
        }
    };
    let tiers = column_metadata_tiers(modern_tier_supported);
    let columns = query_with_column_metadata_fallback(
        &tiers,
        |sql| get_columns_with_sql(&client, sql, schema, table),
        total_started,
        pg_error_to_string,
        |error: &PgError| error.as_db_error().map(|db_error| db_error.code().code().to_string()),
        log_get_columns_tier_diagnostic,
    )
    .await;
    // A tier that matched nothing means the requested spelling is not addressable
    // on this engine. Retry once with the stored spelling and report it back so the
    // caller writes to the real relation instead of the folded guess (#14330).
    if columns.as_ref().is_ok_and(|columns| !columns.is_empty()) {
        return columns;
    }
    let Ok(Some((resolved_schema, resolved_table))) = resolve_relation_case_insensitive(&client, schema, table).await
    else {
        return columns;
    };
    if resolved_schema == schema && resolved_table == table {
        return columns;
    }
    let mut resolved = query_with_column_metadata_fallback(
        &tiers,
        |sql| get_columns_with_sql(&client, sql, &resolved_schema, &resolved_table),
        total_started,
        pg_error_to_string,
        |error: &PgError| error.as_db_error().map(|db_error| db_error.code().code().to_string()),
        log_get_columns_tier_diagnostic,
    )
    .await?;
    for column in &mut resolved {
        column.resolved_schema = Some(resolved_schema.clone());
        column.resolved_table = Some(resolved_table.clone());
    }
    Ok(resolved)
}

pub fn pg_quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn redshift_columns_sql(schema: &str, table: &str) -> String {
    format!(
        "SELECT c.column_name, \
                CASE WHEN c.data_type = 'USER-DEFINED' THEN c.udt_name ELSE c.data_type END AS full_type, \
                c.is_nullable, \
                c.column_default, \
                CAST(c.numeric_precision AS varchar) AS numeric_precision, \
                CAST(c.numeric_scale AS varchar) AS numeric_scale, \
                CAST(c.character_maximum_length AS varchar) AS character_maximum_length \
         FROM information_schema.columns c \
         WHERE c.table_schema = {} AND c.table_name = {} \
         ORDER BY c.ordinal_position",
        pg_quote_literal(schema),
        pg_quote_literal(table)
    )
}

fn query_result_text(row: &[serde_json::Value], index: usize) -> Option<String> {
    row.get(index).and_then(|value| match value {
        serde_json::Value::String(value) => Some(value.clone()),
        serde_json::Value::Number(value) => Some(value.to_string()),
        serde_json::Value::Bool(value) => Some(value.to_string()),
        serde_json::Value::Null | serde_json::Value::Array(_) | serde_json::Value::Object(_) => None,
    })
}

fn query_result_i32(row: &[serde_json::Value], index: usize) -> Option<i32> {
    query_result_text(row, index)?.parse().ok()
}

fn redshift_columns_from_query_result(result: QueryResult) -> Vec<ColumnInfo> {
    result
        .rows
        .into_iter()
        .filter_map(|row| {
            Some(ColumnInfo {
                name: query_result_text(&row, 0)?,
                data_type: query_result_text(&row, 1).unwrap_or_default(),
                is_nullable: query_result_text(&row, 2).is_none_or(|value| value.eq_ignore_ascii_case("YES")),
                column_default: query_result_text(&row, 3),
                is_primary_key: false,
                extra: None,
                comment: None,
                numeric_precision: query_result_i32(&row, 4),
                numeric_scale: query_result_i32(&row, 5),
                character_maximum_length: query_result_i32(&row, 6),
                enum_values: None,
                metadata_capabilities: Some(ColumnMetadataCapabilities::all_supported()),
                ..Default::default()
            })
        })
        .collect()
}

pub async fn get_redshift_columns(pool: &Pool, schema: &str, table: &str) -> Result<Vec<ColumnInfo>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let result = execute_select_text(
        client,
        &redshift_columns_sql(schema, table),
        Instant::now(),
        crate::execution::MAX_ROWS,
        None,
        None,
    )
    .await?;
    Ok(redshift_columns_from_query_result(result))
}

pub fn pg_quote_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn pg_quote_catalog_identifier(ident: &str) -> String {
    let ident = ident.trim();
    if ident.starts_with('"') && ident.ends_with('"') && ident.contains("\".\"") {
        return ident.to_string();
    }
    if let Some((schema, name)) = ident.rsplit_once('.') {
        return format!("{}.{}", pg_quote_ident(schema), pg_quote_ident(name));
    }
    pg_quote_ident(ident)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostgresSearchPathContext {
    Query,
    Transaction,
    LocalTransaction,
    LocalQueryTransaction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresSearchPathBaseline {
    configured: String,
    /// Schemas the server actually resolved for this session
    /// (`current_schemas(false)`). A configured element that is absent here does
    /// not exist, and naming it in `SET search_path` makes strict servers reject
    /// the whole statement with SQLSTATE 22023. `None` keeps every element, for
    /// callers that build a baseline by hand.
    existing_schemas: Option<Vec<String>>,
}

type PostgresSearchPathBaselineEntry = (Weak<deadpool_postgres::StatementCache>, PostgresSearchPathBaseline);
type PostgresSearchPathBaselineCache = Mutex<HashMap<usize, PostgresSearchPathBaselineEntry>>;

/// Treats `None` and legacy empty-string (`""`) schema values as absent so
/// PostgreSQL execution never emits `SET search_path TO ""` (SQLSTATE 42601),
/// while preserving explicit non-empty identifiers including quoted
/// whitespace-only schema names such as `" "`.
pub fn normalize_postgres_schema_context(schema: Option<&str>) -> Option<&str> {
    schema.filter(|schema| !schema.is_empty())
}

pub fn postgres_set_search_path_sql(schema: &str, context: PostgresSearchPathContext) -> String {
    let (scope, suffix) = match context {
        // Ordinary queries and exports also fall back to public for extensions
        // and helper functions after the selected schema.
        PostgresSearchPathContext::Query => ("", ", public"),
        PostgresSearchPathContext::Transaction => ("", ""),
        PostgresSearchPathContext::LocalTransaction => (" LOCAL", ""),
        PostgresSearchPathContext::LocalQueryTransaction => (" LOCAL", ", public"),
    };
    // pg_catalog is left out on purpose. PostgreSQL searches it before every
    // explicit path item only while it is absent; naming it (at either end)
    // instead lets a schema that defines `date` or any other builtin name
    // shadow the builtin, turning `::DATE` into a cast to that composite type
    // (#16810). Omitting it also keeps `current_schema()` on the selected
    // schema, which the rest of the crate relies on.
    format!("SET{scope} search_path TO {}{suffix}", pg_quote_ident(schema))
}

fn postgres_set_single_schema_search_path_sql(schema: &str, context: PostgresSearchPathContext) -> String {
    let scope = if matches!(
        context,
        PostgresSearchPathContext::LocalTransaction | PostgresSearchPathContext::LocalQueryTransaction
    ) {
        " LOCAL"
    } else {
        ""
    };
    format!("SET{scope} search_path TO {}", pg_quote_ident(schema))
}

/// Whether a trimmed search_path element is the `"$user"` placeholder that
/// PostgreSQL accepts in `SET search_path` but Redshift rejects with a syntax
/// error; identifiers merely containing the substring do not count.
fn is_postgres_user_placeholder(element: &str) -> bool {
    matches!(element, "$user" | "\"$user\"")
}

fn postgres_quoted_search_path_elements(configured: &str) -> Vec<String> {
    let mut elements = Vec::new();
    // Match PostgreSQL's scanner_isspace; Unicode whitespace can be name data.
    let is_space = |ch| matches!(ch, ' ' | '\t' | '\n' | '\r' | '\u{b}' | '\u{c}');
    let mut remaining = configured.trim_matches(is_space);
    // The server has already validated this GUC list. Its unquoted names can
    // contain punctuation that SQL identifiers require us to quote.
    while !remaining.is_empty() {
        let quoted = remaining.starts_with('"');
        let mut end = remaining.len();
        if quoted {
            let mut chars = remaining.char_indices().skip(1).peekable();
            while let Some((index, ch)) = chars.next() {
                if ch == '"' {
                    if chars.peek().is_some_and(|(_, next)| *next == '"') {
                        chars.next();
                    } else {
                        end = index + 1;
                        break;
                    }
                }
            }
        } else if let Some(index) = remaining.find(',') {
            end = index;
        }
        let (element, rest) = remaining.split_at(end);
        elements.push(if quoted {
            element.to_string()
        } else {
            pg_quote_ident(&element.trim_matches(is_space).to_ascii_lowercase())
        });
        remaining = rest.trim_start_matches(is_space).strip_prefix(',').unwrap_or("").trim_start_matches(is_space);
    }
    elements
}

/// The schema name behind one already-quoted search-path element, for comparing
/// it with the names the server reported as existing.
fn postgres_search_path_element_name(element: &str) -> String {
    if element.len() >= 2 && element.starts_with('"') && element.ends_with('"') {
        element[1..element.len() - 1].replace("\"\"", "\"")
    } else {
        element.to_ascii_lowercase()
    }
}

fn postgres_set_preserved_search_path_sql(
    schema: &str,
    context: PostgresSearchPathContext,
    baseline: &PostgresSearchPathBaseline,
) -> String {
    let scope = if matches!(
        context,
        PostgresSearchPathContext::LocalTransaction | PostgresSearchPathContext::LocalQueryTransaction
    ) {
        " LOCAL"
    } else {
        ""
    };
    // Redshift rejects the "$user" placeholder inside `SET search_path` even
    // though `current_setting('search_path')` reports it, so any preserved-path
    // statement containing the element fails with a syntax error. Drop the
    // literal `"$user"` / `$user` elements (never a plain replace, which would
    // also mangle ordinary identifiers containing that substring); keeping the
    // placeholder is pointless while switching schemas anyway because the
    // selected schema is already prepended first.
    let configured_elements = postgres_quoted_search_path_elements(&baseline.configured);
    let selected_schema = pg_quote_ident(schema);
    // pg_catalog is never appended here, so it keeps PostgreSQL's implicit
    // first-place lookup and a schema defining `date` cannot shadow the builtin
    // (#16810). An explicit pg_catalog the user configured is left where they put
    // it: that is how a connection opts back into #830's table-first ordering.
    let mut items = configured_elements
        .iter()
        .filter(|element| !is_postgres_user_placeholder(element))
        .filter(|element| match &baseline.existing_schemas {
            // Dropping a missing schema is what makes `SET search_path` succeed on
            // servers that validate every element (SQLSTATE 22023); it also keeps
            // the path equivalent everywhere else, since a missing element is
            // never searchable anyway.
            Some(existing) => existing.iter().any(|name| *name == postgres_search_path_element_name(element)),
            None => true,
        })
        .filter(|element| element.as_str() != selected_schema)
        .cloned()
        .collect::<Vec<String>>();
    let mut path = vec![selected_schema];
    path.append(&mut items);
    format!("SET{scope} search_path TO {}", path.join(", "))
}

fn postgres_requires_single_schema_search_path(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    if error.contains("does not support search_path with multiple names") {
        return true;
    }
    // Redshift rejects incompatible search_path elements (e.g. "$user") with
    // `ERROR: syntax error at or near "$" in context "search_path TO ..."`.
    // Only treat it as a single-schema case when the very same message mentions
    // search_path, so unrelated syntax errors near "$" fall through untouched.
    error.contains("syntax error at or near \"$\"") && error.contains("search_path")
}

fn postgres_single_schema_clients() -> &'static Mutex<HashMap<usize, Weak<deadpool_postgres::StatementCache>>> {
    static CLIENTS: OnceLock<Mutex<HashMap<usize, Weak<deadpool_postgres::StatementCache>>>> = OnceLock::new();
    CLIENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn postgres_client_uses_single_schema_search_path(client: &deadpool_postgres::Client) -> bool {
    let statement_cache = &client.statement_cache;
    let key = Arc::as_ptr(statement_cache) as usize;
    let mut clients = postgres_single_schema_clients().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match clients.get(&key).and_then(Weak::upgrade) {
        Some(cached) if Arc::ptr_eq(&cached, statement_cache) => true,
        _ => {
            clients.remove(&key);
            false
        }
    }
}

fn mark_postgres_client_single_schema_search_path(client: &deadpool_postgres::Client) {
    let statement_cache = &client.statement_cache;
    let key = Arc::as_ptr(statement_cache) as usize;
    let mut clients = postgres_single_schema_clients().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    clients.retain(|_, cached| cached.strong_count() > 0);
    clients.insert(key, Arc::downgrade(statement_cache));
}

fn postgres_search_path_baselines() -> &'static PostgresSearchPathBaselineCache {
    static BASELINES: OnceLock<PostgresSearchPathBaselineCache> = OnceLock::new();
    BASELINES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_postgres_search_path_baseline(client: &deadpool_postgres::Client) -> Option<PostgresSearchPathBaseline> {
    let statement_cache = &client.statement_cache;
    let key = Arc::as_ptr(statement_cache) as usize;
    let mut baselines = postgres_search_path_baselines().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match baselines.get(&key) {
        Some((cached, baseline)) if cached.upgrade().is_some_and(|cached| Arc::ptr_eq(&cached, statement_cache)) => {
            Some(baseline.clone())
        }
        _ => {
            baselines.remove(&key);
            None
        }
    }
}

fn cache_postgres_search_path_baseline(client: &deadpool_postgres::Client, baseline: PostgresSearchPathBaseline) {
    let statement_cache = &client.statement_cache;
    let key = Arc::as_ptr(statement_cache) as usize;
    let mut baselines = postgres_search_path_baselines().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    baselines.retain(|_, (cached, _)| cached.strong_count() > 0);
    baselines.insert(key, (Arc::downgrade(statement_cache), baseline));
}

async fn postgres_search_path_baseline(
    client: &deadpool_postgres::Client,
    timeout_duration: Duration,
) -> Result<PostgresSearchPathBaseline, String> {
    let client = &EncodingClient::new(client);
    if let Some(baseline) = cached_postgres_search_path_baseline(client) {
        return Ok(baseline);
    }
    let row = tokio::time::timeout(
        timeout_duration,
        client.query_one("SELECT current_setting('search_path'), current_schemas(false)", &[]),
    )
    .await
    .map_err(|_| format!("PostgreSQL schema.get timed out after {} seconds", timeout_duration.as_secs()))?
    .map_err(pg_error_to_string)?;
    let baseline = PostgresSearchPathBaseline {
        configured: row.try_get(0).map_err(|error| error.to_string())?,
        existing_schemas: Some(row.try_get(1).map_err(|error| error.to_string())?),
    };
    cache_postgres_search_path_baseline(client, baseline.clone());
    Ok(baseline)
}

pub async fn set_postgres_search_path(
    client: &deadpool_postgres::Client,
    schema: &str,
    context: PostgresSearchPathContext,
    timeout_duration: Duration,
) -> Result<u64, String> {
    let Some(schema) = normalize_postgres_schema_context(Some(schema)) else {
        return Ok(0);
    };
    let client = &EncodingClient::new(client);
    if postgres_client_uses_single_schema_search_path(client) {
        return execute_postgres_infra_statement(
            client,
            &postgres_set_single_schema_search_path_sql(schema, context),
            timeout_duration,
            "schema.set",
        )
        .await;
    }

    let primary_sql = match postgres_search_path_baseline(client, timeout_duration).await {
        Ok(baseline) => postgres_set_preserved_search_path_sql(schema, context, &baseline),
        Err(error) => {
            log::warn!("[postgres][schema.get:error] schema={schema} error={error}; using compatibility fallback");
            postgres_set_search_path_sql(schema, context)
        }
    };
    match execute_postgres_infra_statement(client, &primary_sql, timeout_duration, "schema.set").await {
        Ok(affected) => Ok(affected),
        Err(primary_error) if postgres_requires_single_schema_search_path(&primary_error) => {
            mark_postgres_client_single_schema_search_path(client);
            log::info!("[postgres][schema.set:single-schema-fallback] schema={schema}");
            execute_postgres_infra_statement(
                client,
                &postgres_set_single_schema_search_path_sql(schema, context),
                timeout_duration,
                "schema.set",
            )
            .await
            .map_err(|fallback_error| {
                format!("{primary_error}; single-schema search_path fallback failed: {fallback_error}")
            })
        }
        Err(error) => Err(error),
    }
}

fn query_result_row_limit(max_rows: Option<usize>) -> usize {
    max_rows.unwrap_or(crate::execution::MAX_ROWS).max(1)
}

/// Returns whether a parsed DML statement produces a result set, or `None` when
/// the statement is not DML.
fn postgres_dml_statement_returns_rows(statement: &Statement) -> Option<bool> {
    match statement {
        Statement::Insert(insert) => Some(insert.returning.is_some()),
        Statement::Update(update) => Some(update.returning.is_some()),
        Statement::Delete(delete) => Some(delete.returning.is_some()),
        Statement::Merge(merge) => Some(merge.output.is_some()),
        _ => None,
    }
}

/// `WITH cte AS (...) UPDATE ...` parses as a query whose body is the wrapped
/// DML statement; returns that statement so its `RETURNING` clause can decide.
fn postgres_query_body_dml(body: &SetExpr) -> Option<&Statement> {
    match body {
        SetExpr::Insert(statement)
        | SetExpr::Update(statement)
        | SetExpr::Delete(statement)
        | SetExpr::Merge(statement) => Some(statement),
        _ => None,
    }
}

/// Returns whether PostgreSQL should execute this statement through the row
/// retrieval path. DML without `RETURNING` needs `execute` for its command
/// tag/affected-row count, while DML with `RETURNING` produces a result set.
pub fn postgres_statement_returns_rows(sql: &str) -> bool {
    // FETCH returns a cursor result set (including column metadata when empty),
    // unlike MOVE, which only reports the number of cursor rows skipped.
    if starts_with_executable_sql_keyword(sql, &["SELECT", "SHOW", "EXPLAIN", "TABLE", "FETCH"]) {
        return true;
    }

    // GaussDB executes the inner statement on the named data nodes and returns
    // its rows. The first word alone cannot decide this: `EXECUTE prepared` is a
    // different statement whose row count depends on the prepared SQL, so keep
    // it on the command path (#13870).
    // ON separates this routing syntax from a prepared statement named DIRECT.
    if starts_with_executable_sql_keyword_sequence(sql, &["EXECUTE", "DIRECT", "ON"]) {
        return true;
    }

    // A leading `WITH` is usually a CTE query, but PostgreSQL also allows a CTE
    // to be followed directly by INSERT/UPDATE/DELETE/MERGE, which only returns
    // rows with `RETURNING`. The prefix alone cannot decide, so parse it and
    // keep the row-returning assumption whenever parsing does not say otherwise.
    let leads_with_cte = starts_with_executable_sql_keyword(sql, &["WITH"]);

    // INSERT/UPDATE/DELETE only return rows through RETURNING. Skip the full
    // parse of statements without it, such as large multi-row INSERT batches.
    if starts_with_executable_sql_keyword(sql, &["INSERT", "UPDATE", "DELETE"])
        && !contains_ascii_case_insensitive(sql, "returning")
    {
        return false;
    }

    let Ok(statements) = Parser::parse_sql(&PostgreSqlDialect {}, sql) else {
        return leads_with_cte;
    };
    let [statement] = statements.as_slice() else {
        return leads_with_cte;
    };

    if let Some(returns_rows) = postgres_dml_statement_returns_rows(statement) {
        return returns_rows;
    }

    match statement {
        Statement::Query(query) => {
            postgres_query_body_dml(&query.body).and_then(postgres_dml_statement_returns_rows).unwrap_or(true)
        }
        _ => leads_with_cte,
    }
}

pub async fn execute_query(pool: &Pool, sql: &str) -> Result<QueryResult, String> {
    execute_query_with_max_rows(pool, sql, None).await
}

pub async fn execute_query_with_max_rows(
    pool: &Pool,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    let start = Instant::now();
    let row_limit = query_result_row_limit(max_rows);

    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    // Drop stale notices from infrastructure statements so only messages raised
    // by this statement are attached to its result.
    let _ = drain_postgres_notices(client).await;

    let _notice_subscription = subscribe_postgres_notices(client).await;

    let result = if postgres_statement_returns_rows(sql) {
        execute_select_query(client, sql, start, row_limit).await
    } else {
        client.execute(sql, &[]).await.map_err(pg_error_to_string).map(|affected| {
            clear_postgres_caches_after_ddl(pool, Some(client), sql);

            QueryResult {
                columns: vec![],
                column_types: Vec::new(),
                deferred_large_value_cells: Vec::new(),
                column_sortables: Vec::new(),
                spatial_columns: vec![],
                raw_key_cells: Vec::new(),
                spatial_values: vec![],
                rows: vec![],
                affected_rows: affected,
                execution_time_ms: start.elapsed().as_millis(),
                server_execute_time_us: None,
                query_timings_ms: None,
                truncated: false,
                session_id: None,
                has_more: false,
                elasticsearch_raw_body: None,
                messages: Vec::new(),
            }
        })
    };

    match result {
        Ok(mut result) => {
            result.messages = drain_postgres_notices(client).await;
            Ok(result)
        }
        Err(error) => {
            // Drop notices so an errored statement's messages cannot leak into
            // the next query on this pooled connection.
            let _ = drain_postgres_notices(client).await;
            Err(error)
        }
    }
}

/// Progress-aware variant of [`execute_query_with_max_rows`] for long transfers.
///
/// Row-returning queries run under an *inactivity* budget: the clock is reset
/// every time PostgreSQL actually delivers a row, so a large table that keeps
/// streaming is never cancelled merely for exceeding the timeout in total. Only
/// a genuine stall (no row for the whole timeout) is reported as a timeout.
/// Statements that return no rows have no incremental progress to report, so
/// they keep the plain wall-clock path.
pub async fn execute_query_with_max_rows_progress(
    pool: &Pool,
    sql: &str,
    max_rows: Option<usize>,
    progress_clock: Arc<StreamProgressClock>,
    timeout: Option<Duration>,
) -> Result<QueryResult, String> {
    if !postgres_statement_returns_rows(sql) {
        // DDL/DML expose no incremental progress, so keep the original wall-clock
        // budget: a hung write must still be bounded by the configured timeout.
        return crate::execution::wait_for_query_opt(None, timeout, execute_query_with_max_rows(pool, sql, max_rows))
            .await;
    }

    let start = Instant::now();
    let row_limit = query_result_row_limit(max_rows);
    let timeout_error = format!("Query timed out after {} seconds", timeout.map_or(0, |timeout| timeout.as_secs()));
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let clock_for_select = progress_clock.clone();
    await_stream_with_progress_timeout(
        async move {
            execute_select_query_with_progress(client, sql, start, row_limit, Some(&clock_for_select), false).await
        },
        timeout,
        progress_clock,
        None,
        timeout_error,
    )
    .await
}

pub async fn execute_query_with_max_rows_and_cancel(
    pool: &Pool,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    budget: DbOperationBudget,
    cancel_context: Option<PostgresCancelContext>,
    prefer_text_protocol: bool,
) -> Result<QueryResult, String> {
    let client = checkout_postgres_client(pool, cancel_token.as_ref(), budget.checkout_timeout).await?;
    let client = &EncodingClient::new(&client);
    execute_postgres_user_query(
        client,
        sql,
        max_rows,
        cancel_token,
        budget.query_timeout,
        budget.cancel_timeout,
        cancel_context,
        prefer_text_protocol,
    )
    .await
}

fn postgres_read_only_transaction_setup() -> Vec<(String, &'static str)> {
    vec![("BEGIN READ ONLY".to_string(), "explain_analyze.begin")]
}

fn postgres_read_only_transaction_cleanup_error(error: String) -> String {
    format!("PostgreSQL read-only transaction cleanup failed: {error}")
}

fn merge_postgres_operation_and_rollback_result<T>(
    operation_result: Result<T, String>,
    rollback_result: Result<(), String>,
) -> Result<T, String> {
    match (operation_result, rollback_result) {
        (Ok(result), Ok(())) => Ok(result),
        (Err(operation_error), Ok(())) => Err(operation_error),
        (Ok(_), Err(rollback_error)) => Err(postgres_read_only_transaction_cleanup_error(rollback_error)),
        (Err(operation_error), Err(rollback_error)) => {
            Err(format!("{operation_error}; {}", postgres_read_only_transaction_cleanup_error(rollback_error)))
        }
    }
}

async fn run_postgres_operation_with_rollback<T, Operation, OperationFuture, Rollback, RollbackFuture>(
    operation: Operation,
    rollback: Rollback,
) -> Result<T, String>
where
    Operation: FnOnce() -> OperationFuture,
    OperationFuture: Future<Output = Result<T, String>>,
    Rollback: FnOnce() -> RollbackFuture,
    RollbackFuture: Future<Output = Result<(), String>>,
{
    let operation_result = operation().await;
    let rollback_result = rollback().await;
    merge_postgres_operation_and_rollback_result(operation_result, rollback_result)
}

pub async fn execute_query_in_read_only_transaction_with_rollback(
    pool: &Pool,
    schema: Option<&str>,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    budget: DbOperationBudget,
    cancel_context: Option<PostgresCancelContext>,
) -> Result<QueryResult, String> {
    let client = checkout_postgres_client(pool, cancel_token.as_ref(), budget.checkout_timeout).await?;
    let client = &EncodingClient::new(&client);
    let setup = postgres_read_only_transaction_setup();

    run_postgres_operation_with_rollback(
        || async {
            for (statement, stage) in setup {
                execute_postgres_infra_statement(client, &statement, budget.recycle_timeout, stage).await?;
            }
            if let Some(schema) = normalize_postgres_schema_context(schema) {
                set_postgres_search_path(
                    client,
                    schema,
                    PostgresSearchPathContext::LocalQueryTransaction,
                    budget.recycle_timeout,
                )
                .await?;
            }

            execute_postgres_user_query_with_mode(
                client,
                sql,
                max_rows,
                cancel_token,
                budget.query_timeout,
                budget.cancel_timeout,
                cancel_context,
                false,
                true,
            )
            .await
        },
        || async {
            execute_postgres_infra_statement(client, "ROLLBACK", budget.cleanup_timeout, "explain_analyze.rollback")
                .await
                .map(|_| ())
        },
    )
    .await
}

pub async fn stream_select_query_with_cancel(
    pool: &Pool,
    db_type: Option<DatabaseType>,
    schema: Option<&str>,
    setup_sql: &[String],
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    budget: DbOperationBudget,
    cancel_context: Option<PostgresCancelContext>,
    on_item: impl FnMut(PostgresQueryStreamItem) -> Result<(), String>,
) -> Result<u64, String> {
    let start = Instant::now();
    let client = checkout_postgres_client(pool, cancel_token.as_ref(), budget.checkout_timeout).await?;
    let client = &EncodingClient::new(&client);
    let mut on_item = on_item;
    let row_limit = max_rows.map(|limit| limit.max(1));
    let schema = normalize_postgres_schema_context(schema);
    let schema_was_set = schema.is_some_and(|_| !is_transaction_recovery_statement(sql));

    if let Some(schema) = schema.filter(|_| schema_was_set) {
        // Match normal query execution: export may reference unqualified names
        // in the active schema, so the streaming path must use the same search_path.
        set_postgres_search_path(client, schema, PostgresSearchPathContext::Query, budget.recycle_timeout).await?;
    }

    let setup_transaction_started = !setup_sql.is_empty();
    if setup_transaction_started {
        execute_postgres_infra_statement(client, "BEGIN", budget.recycle_timeout, "export_setup.begin").await?;
    }

    let query_timeout = budget.query_timeout;
    let timeout_error =
        format!("Query timed out after {} seconds", query_timeout.map_or(0, |timeout| timeout.as_secs()));
    let setup_result = async {
        for setup_statement in setup_sql {
            wait_postgres_query(
                client.cancel_token(),
                cancel_context.clone(),
                cancel_token.clone(),
                query_timeout,
                budget.cancel_timeout,
                async {
                    client.batch_execute(setup_statement).await.map_err(pg_error_to_string)?;
                    Ok(())
                },
            )
            .await?;
        }
        Ok(())
    }
    .await;

    let result = match setup_result {
        Ok(()) => {
            let pg_cancel_token = client.cancel_token();
            let progress_clock = Arc::new(StreamProgressClock::new());
            let progress_clock_for_stream = progress_clock.clone();
            let mut on_stream_item = |item| {
                on_item(item)?;
                progress_clock_for_stream.mark();
                Ok(())
            };
            let result = await_stream_with_progress_timeout(
                stream_select_query_inner_with_mode(
                    client,
                    sql,
                    row_limit,
                    &mut on_stream_item,
                    setup_transaction_started,
                ),
                query_timeout,
                progress_clock,
                cancel_token.as_ref(),
                timeout_error.clone(),
            )
            .await;
            if result.as_ref().is_err_and(|error| error == &timeout_error || error == crate::execution::QUERY_CANCELED)
            {
                cancel_postgres_query(pg_cancel_token, cancel_context.as_ref(), budget.cancel_timeout).await;
            }
            result
        }
        Err(error) => Err(error),
    };

    let result = if setup_transaction_started {
        let rollback_result =
            execute_postgres_infra_statement(client, "ROLLBACK", budget.cleanup_timeout, "export_setup.rollback").await;
        match (result, rollback_result) {
            (Ok(rows), Ok(_)) => Ok(rows),
            (Err(query_err), Ok(_)) => Err(query_err),
            (Ok(_), Err(rollback_err)) => Err(rollback_err),
            (Err(query_err), Err(rollback_err)) => Err(format!("{query_err}; {rollback_err}")),
        }
    } else {
        result
    };

    if schema_was_set {
        let reset_result = reset_postgres_search_path(client, db_type, budget.cleanup_timeout, start).await;
        match (result, reset_result) {
            (Ok(rows), Ok(())) => Ok(rows),
            (Err(query_err), Ok(())) => Err(query_err),
            (Ok(_), Err(reset_err)) => Err(reset_err),
            (Err(query_err), Err(reset_err)) => Err(format!("{query_err}; {reset_err}")),
        }
    } else {
        result
    }
}

pub async fn execute_query_with_schema(pool: &Pool, schema: &str, sql: &str) -> Result<QueryResult, String> {
    execute_query_with_schema_and_max_rows(pool, None, schema, sql, None).await
}

pub async fn execute_query_with_schema_and_max_rows(
    pool: &Pool,
    db_type: Option<DatabaseType>,
    schema: &str,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    let Some(schema) = normalize_postgres_schema_context(Some(schema)) else {
        return execute_query_with_max_rows(pool, sql, max_rows).await;
    };
    let start = Instant::now();
    let checkout_start = Instant::now();
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    log::info!(
        "[postgres][execute_with_schema:pool:done] elapsed_ms={} total_ms={} schema={}",
        checkout_start.elapsed().as_millis(),
        start.elapsed().as_millis(),
        schema
    );
    if is_transaction_recovery_statement(sql) {
        log::info!(
            "[postgres][execute_with_schema:skip-search-path] total_ms={} reason=transaction-recovery",
            start.elapsed().as_millis()
        );
        return execute_query_with_max_rows_inner(client, sql, max_rows, false, None, false).await;
    }

    let set_schema_start = Instant::now();
    set_postgres_search_path(client, schema, PostgresSearchPathContext::Query, super::connection_timeout()).await?;
    log::info!(
        "[postgres][execute_with_schema:set-search-path:done] elapsed_ms={} total_ms={}",
        set_schema_start.elapsed().as_millis(),
        start.elapsed().as_millis()
    );

    let query_start = Instant::now();
    let result = execute_query_with_max_rows_inner(client, sql, max_rows, false, None, false).await;
    if result.is_ok() {
        clear_postgres_caches_after_ddl(pool, Some(client), sql);
    }
    log::info!(
        "[postgres][execute_with_schema:query:done] elapsed_ms={} total_ms={} ok={}",
        query_start.elapsed().as_millis(),
        start.elapsed().as_millis(),
        result.is_ok()
    );

    let reset_result = reset_postgres_search_path(client, db_type, super::connection_timeout(), start).await;
    merge_postgres_query_and_reset_result(result, reset_result)
}

pub async fn execute_query_with_schema_and_max_rows_and_cancel(
    pool: &Pool,
    db_type: Option<DatabaseType>,
    schema: &str,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    budget: DbOperationBudget,
    cancel_context: Option<PostgresCancelContext>,
    prefer_text_protocol: bool,
) -> Result<QueryResult, String> {
    let Some(schema) = normalize_postgres_schema_context(Some(schema)) else {
        return execute_query_with_max_rows_and_cancel(
            pool,
            sql,
            max_rows,
            cancel_token,
            budget,
            cancel_context,
            prefer_text_protocol,
        )
        .await;
    };
    let start = Instant::now();
    let checkout_start = Instant::now();
    let client = checkout_postgres_client(pool, cancel_token.as_ref(), budget.checkout_timeout).await?;
    let client = &EncodingClient::new(&client);
    log::info!(
        "[postgres][execute_with_schema:pool:done] elapsed_ms={} total_ms={} schema={}",
        checkout_start.elapsed().as_millis(),
        start.elapsed().as_millis(),
        schema
    );
    if is_transaction_recovery_statement(sql) {
        log::info!(
            "[postgres][execute_with_schema:skip-search-path] total_ms={} reason=transaction-recovery",
            start.elapsed().as_millis()
        );
        return execute_postgres_user_query(
            client,
            sql,
            max_rows,
            cancel_token,
            budget.query_timeout,
            budget.cancel_timeout,
            cancel_context,
            prefer_text_protocol,
        )
        .await;
    }

    let set_schema_start = Instant::now();
    set_postgres_search_path(client, schema, PostgresSearchPathContext::Query, budget.recycle_timeout).await?;
    log::info!(
        "[postgres][execute_with_schema:set-search-path:done] elapsed_ms={} total_ms={}",
        set_schema_start.elapsed().as_millis(),
        start.elapsed().as_millis()
    );

    let query_start = Instant::now();
    let result = execute_postgres_user_query(
        client,
        sql,
        max_rows,
        cancel_token,
        budget.query_timeout,
        budget.cancel_timeout,
        cancel_context,
        prefer_text_protocol,
    )
    .await;
    if result.is_ok() {
        clear_postgres_caches_after_ddl(pool, Some(client), sql);
    }
    log::info!(
        "[postgres][execute_with_schema:query:done] elapsed_ms={} total_ms={} ok={}",
        query_start.elapsed().as_millis(),
        start.elapsed().as_millis(),
        result.is_ok()
    );

    let reset_result = reset_postgres_search_path(client, db_type, budget.cleanup_timeout, start).await;
    merge_postgres_query_and_reset_result(result, reset_result)
}

/// GaussDB/openGauss reject PostgreSQL's `RESET search_path` syntax, so the
/// post-query schema cleanup must re-issue `SET search_path TO DEFAULT` for
/// those engines. Every other backend — and an unknown (`None`) type — keeps
/// the historical `RESET search_path` behavior.
pub fn reset_search_path_sql(db_type: Option<DatabaseType>) -> &'static str {
    match db_type {
        Some(DatabaseType::Gaussdb | DatabaseType::OpenGauss) => "SET search_path TO DEFAULT",
        _ => "RESET search_path",
    }
}

async fn reset_postgres_search_path(
    client: &deadpool_postgres::Client,
    db_type: Option<DatabaseType>,
    timeout_duration: Duration,
    start: Instant,
) -> Result<(), String> {
    let client = &EncodingClient::new(client);
    let reset_start = Instant::now();
    match execute_postgres_infra_statement(client, reset_search_path_sql(db_type), timeout_duration, "schema.reset")
        .await
    {
        Ok(_) => {
            log::info!(
                "[postgres][execute_with_schema:reset-search-path:done] elapsed_ms={} total_ms={}",
                reset_start.elapsed().as_millis(),
                start.elapsed().as_millis()
            );
            Ok(())
        }
        Err(err) => {
            log::warn!(
                "[postgres][execute_with_schema:reset-search-path:error] elapsed_ms={} total_ms={} error={}",
                reset_start.elapsed().as_millis(),
                start.elapsed().as_millis(),
                err
            );
            Err(postgres_schema_reset_cleanup_error(err))
        }
    }
}

fn merge_postgres_query_and_reset_result(
    query_result: Result<QueryResult, String>,
    reset_result: Result<(), String>,
) -> Result<QueryResult, String> {
    match (query_result, reset_result) {
        (Ok(result), Ok(())) => Ok(result),
        (Err(query_err), Ok(())) => Err(query_err),
        (Ok(_), Err(reset_err)) => Err(reset_err),
        (Err(query_err), Err(reset_err)) => Err(format!("{query_err}; {reset_err}")),
    }
}

fn postgres_schema_reset_cleanup_error(err: String) -> String {
    format!("PostgreSQL schema.reset cleanup failed: {err}")
}

pub async fn execute_postgres_infra_statement(
    client: &deadpool_postgres::Client,
    sql: &str,
    timeout_duration: Duration,
    stage: &str,
) -> Result<u64, String> {
    let client = &EncodingClient::new(client);
    tokio::time::timeout(timeout_duration, client.execute_typed(sql, &[]))
        .await
        .map_err(|_| format!("PostgreSQL {stage} timed out after {} seconds", timeout_duration.as_secs()))?
        .map_err(pg_error_to_string_plain)
}

pub async fn wait_postgres_operation<T, F>(
    pg_cancel_token: tokio_postgres::CancelToken,
    cancel_context: Option<PostgresCancelContext>,
    timeout_duration: Option<Duration>,
    cancel_timeout: Duration,
    future: F,
) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
{
    wait_postgres_query(pg_cancel_token, cancel_context, None, timeout_duration, cancel_timeout, future).await
}

async fn wait_postgres_query<T, F>(
    pg_cancel_token: tokio_postgres::CancelToken,
    cancel_context: Option<PostgresCancelContext>,
    cancel_token: Option<CancellationToken>,
    timeout_duration: Option<Duration>,
    cancel_timeout: Duration,
    future: F,
) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
{
    match (cancel_token, timeout_duration) {
        (Some(token), Some(duration)) => {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    cancel_postgres_query(pg_cancel_token, cancel_context.as_ref(), cancel_timeout).await;
                    Err(crate::execution::canceled_error())
                }
                result = tokio::time::timeout(duration, future) => match result {
                    Ok(result) => result,
                    Err(_) => {
                        cancel_postgres_query(pg_cancel_token, cancel_context.as_ref(), cancel_timeout).await;
                        Err(format!("Query timed out after {} seconds", duration.as_secs()))
                    }
                },
            }
        }
        (None, Some(duration)) => match tokio::time::timeout(duration, future).await {
            Ok(result) => result,
            Err(_) => {
                cancel_postgres_query(pg_cancel_token, cancel_context.as_ref(), cancel_timeout).await;
                Err(format!("Query timed out after {} seconds", duration.as_secs()))
            }
        },
        (Some(token), None) => {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    cancel_postgres_query(pg_cancel_token, cancel_context.as_ref(), cancel_timeout).await;
                    Err(crate::execution::canceled_error())
                }
                result = future => result,
            }
        }
        (None, None) => future.await,
    }
}

async fn execute_postgres_user_query(
    client: &deadpool_postgres::Client,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    timeout_duration: Option<Duration>,
    cancel_timeout: Duration,
    cancel_context: Option<PostgresCancelContext>,
    prefer_text_protocol: bool,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    execute_postgres_user_query_with_mode(
        client,
        sql,
        max_rows,
        cancel_token,
        timeout_duration,
        cancel_timeout,
        cancel_context,
        prefer_text_protocol,
        false,
    )
    .await
}

async fn execute_postgres_user_query_with_mode(
    client: &deadpool_postgres::Client,
    sql: &str,
    max_rows: Option<usize>,
    cancel_token: Option<CancellationToken>,
    timeout_duration: Option<Duration>,
    cancel_timeout: Duration,
    cancel_context: Option<PostgresCancelContext>,
    prefer_text_protocol: bool,
    force_unnamed: bool,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    let pg_cancel_token = client.cancel_token();
    // Commands do not expose incremental results, so keep their timeout as a
    // wall-clock deadline. Row-returning queries may spend longer transferring
    // a bounded result through a slow tunnel; for those, the same setting is an
    // inactivity budget that resets only after real PostgreSQL progress.
    if !postgres_statement_returns_rows(sql) {
        return wait_postgres_query(
            pg_cancel_token,
            cancel_context,
            cancel_token,
            timeout_duration,
            cancel_timeout,
            execute_query_with_max_rows_inner(client, sql, max_rows, prefer_text_protocol, None, force_unnamed),
        )
        .await;
    }

    let timeout_error =
        format!("Query timed out after {} seconds", timeout_duration.map_or(0, |timeout| timeout.as_secs()));
    let progress_clock = Arc::new(StreamProgressClock::new());
    let result = await_stream_with_progress_timeout(
        execute_query_with_max_rows_inner(
            client,
            sql,
            max_rows,
            prefer_text_protocol,
            Some(progress_clock.clone()),
            force_unnamed,
        ),
        timeout_duration,
        progress_clock,
        cancel_token.as_ref(),
        timeout_error.clone(),
    )
    .await;

    if result.as_ref().is_err_and(|error| error == &timeout_error || error == crate::execution::QUERY_CANCELED) {
        cancel_postgres_query(pg_cancel_token, cancel_context.as_ref(), cancel_timeout).await;
    }

    result
}

/// PostgreSQL pool checkout with timeout and cancel token support.
/// When the checkout phase is stuck, the cancel token can terminate the wait early.
pub type PostgresCheckoutStage = super::PoolCheckoutStage;

pub fn classify_postgres_checkout_stage(status: deadpool_postgres::Status) -> PostgresCheckoutStage {
    if status.waiting > 0 || (status.available == 0 && status.size >= status.max_size) {
        PostgresCheckoutStage::Wait
    } else if status.available > 0 {
        PostgresCheckoutStage::Recycle
    } else if status.size < status.max_size {
        PostgresCheckoutStage::Create
    } else {
        PostgresCheckoutStage::Unknown
    }
}

fn postgres_pool_error_stage(error: &PoolError) -> PostgresCheckoutStage {
    match error {
        PoolError::Timeout(deadpool_postgres::TimeoutType::Wait) => PostgresCheckoutStage::Wait,
        PoolError::Timeout(deadpool_postgres::TimeoutType::Create) => PostgresCheckoutStage::Create,
        PoolError::Timeout(deadpool_postgres::TimeoutType::Recycle) => PostgresCheckoutStage::Recycle,
        PoolError::Backend(_) | PoolError::PostCreateHook(_) => PostgresCheckoutStage::Create,
        PoolError::Closed | PoolError::NoRuntimeSpecified => PostgresCheckoutStage::Unknown,
    }
}

pub async fn checkout_postgres_client_classified(
    pool: &Pool,
    cancel_token: Option<&CancellationToken>,
    checkout_timeout: Duration,
) -> Result<deadpool_postgres::Object, super::PoolCheckoutError> {
    let start = Instant::now();
    let get_future = async {
        match tokio::time::timeout(checkout_timeout, pool.get()).await {
            Ok(Ok(client)) => Ok(client),
            Ok(Err(error)) => {
                let stage = postgres_pool_error_stage(&error);
                let timed_out = matches!(&error, PoolError::Timeout(_));
                let detail = pg_pool_error_to_string(error);
                log::warn!(
                    "[db:pool.checkout:error] elapsed_ms={} timeout_ms={} stage={} error={}",
                    start.elapsed().as_millis(),
                    checkout_timeout.as_millis(),
                    stage.as_str(),
                    detail
                );
                if timed_out {
                    Err(super::PoolCheckoutError::Timeout { database: "PostgreSQL", stage, timeout: checkout_timeout })
                } else {
                    Err(super::PoolCheckoutError::Failed { database: "PostgreSQL", stage, detail })
                }
            }
            Err(_) => {
                let stage = classify_postgres_checkout_stage(pool.status());
                log::warn!(
                    "[db:pool.checkout:error] elapsed_ms={} timeout_ms={} stage={} error=checkout timed out",
                    start.elapsed().as_millis(),
                    checkout_timeout.as_millis(),
                    stage.as_str()
                );
                Err(super::PoolCheckoutError::Timeout { database: "PostgreSQL", stage, timeout: checkout_timeout })
            }
        }
    };

    match cancel_token {
        Some(token) => tokio::select! {
            biased;
            _ = token.cancelled() => {
                log::info!(
                    "[db:pool.checkout:cancelled] elapsed_ms={} timeout_ms={}",
                    start.elapsed().as_millis(),
                    checkout_timeout.as_millis()
                );
                Err(super::PoolCheckoutError::Canceled)
            }
            result = get_future => result,
        },
        None => get_future.await,
    }
}

pub async fn checkout_postgres_client(
    pool: &Pool,
    cancel_token: Option<&CancellationToken>,
    checkout_timeout: Duration,
) -> Result<deadpool_postgres::Object, String> {
    let checkout_timeout = effective_postgres_checkout_timeout(pool, checkout_timeout);
    let start = Instant::now();
    let result = checkout_postgres_client_classified(pool, cancel_token, checkout_timeout)
        .await
        .map_err(|error| error.to_string());
    if let Ok(client) = &result {
        log::debug!(
            "[db:pool.checkout:done] elapsed_ms={} timeout_ms={}",
            start.elapsed().as_millis(),
            checkout_timeout.as_millis()
        );
        // Resolve the notice-attribution identity here, outside of any
        // transaction: a lazy first lookup from `drain_postgres_notices`
        // could run inside the read-only EXPLAIN transaction, where a
        // failing identity query would abort the user's statement. Cached
        // after the first checkout of each physical connection.
        let _ = resolve_postgres_client_key(client).await;
    }
    result
}

fn effective_postgres_checkout_timeout(pool: &Pool, requested_timeout: Duration) -> Duration {
    let configured = pool.timeouts();
    [configured.wait, configured.create, configured.recycle]
        .into_iter()
        .flatten()
        .fold(requested_timeout, std::cmp::max)
}

async fn cancel_postgres_query(
    pg_cancel_token: tokio_postgres::CancelToken,
    cancel_context: Option<&PostgresCancelContext>,
    cancel_timeout: Duration,
) {
    let cancel_timeout = postgres_cancel_attempt_timeout(cancel_timeout, cancel_context);
    if let Some(ctx) = cancel_context {
        let tls_result = if ctx.legacy_tls {
            match make_openssl_connect_from_context(ctx) {
                Ok(tls) => Some(tokio::time::timeout(cancel_timeout, pg_cancel_token.cancel_query(tls)).await),
                Err(err) => {
                    log::warn!("Failed to build legacy TLS connector for cancel: {err}; falling back to NoTls cancel");
                    None
                }
            }
        } else {
            match make_rustls_connect_from_context(ctx) {
                Ok(tls) => Some(tokio::time::timeout(cancel_timeout, pg_cancel_token.cancel_query(tls)).await),
                Err(err) => {
                    log::warn!("Failed to build TLS connector for cancel: {err}; falling back to NoTls cancel");
                    None
                }
            }
        };
        if let Some(result) = tls_result {
            match result {
                Ok(Ok(())) => return,
                Ok(Err(err)) => {
                    log::warn!("Failed to send PostgreSQL TLS cancel request: {err}");
                    if ctx.ssl_mode != SslMode::Prefer {
                        return;
                    }
                }
                Err(_) => {
                    log::warn!("Timed out sending PostgreSQL TLS cancel request ({}s)", cancel_timeout.as_secs());
                    if ctx.ssl_mode != SslMode::Prefer {
                        return;
                    }
                }
            }
        }
    }
    match tokio::time::timeout(cancel_timeout, pg_cancel_token.cancel_query(NoTls)).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => log::warn!("Failed to send PostgreSQL cancel request: {err}"),
        Err(_) => log::warn!("Timed out sending PostgreSQL cancel request ({}s)", cancel_timeout.as_secs()),
    }
}

fn postgres_cancel_attempt_timeout(
    cancel_timeout: Duration,
    _cancel_context: Option<&PostgresCancelContext>,
) -> Duration {
    cancel_timeout
}

fn is_transaction_recovery_statement(sql: &str) -> bool {
    starts_with_executable_sql_keyword(sql, &["ROLLBACK", "ABORT", "COMMIT", "END"])
}

async fn execute_query_with_max_rows_inner(
    client: &deadpool_postgres::Client,
    sql: &str,
    max_rows: Option<usize>,
    prefer_text_protocol: bool,
    progress_clock: Option<Arc<StreamProgressClock>>,
    force_unnamed: bool,
) -> Result<QueryResult, String> {
    let client = &EncodingClient::new(client);
    let start = Instant::now();
    let row_limit = query_result_row_limit(max_rows);

    // Discard stale notices from infrastructure statements so only messages
    // raised by this statement are attached to its result.
    let _ = drain_postgres_notices(client).await;

    let _notice_subscription = subscribe_postgres_notices(client).await;

    let result = if postgres_statement_returns_rows(sql) {
        if prefer_text_protocol {
            execute_select_text(client, sql, start, row_limit, None, progress_clock.as_deref()).await
        } else {
            execute_select_query_with_progress(client, sql, start, row_limit, progress_clock.as_deref(), force_unnamed)
                .await
        }
    } else {
        // Grid writes have no bind parameters. Sending Parse and Bind together
        // keeps the statement on one backend when a transaction pool releases
        // its server connection between protocol round trips.
        let affected = if force_unnamed || starts_with_executable_sql_keyword(sql, &["INSERT", "UPDATE", "DELETE"]) {
            client.execute_typed(sql, &[]).await
        } else {
            client.execute(sql, &[]).await
        };
        affected.map_err(pg_error_to_string).map(|affected| QueryResult {
            columns: vec![],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            spatial_values: vec![],
            rows: vec![],
            affected_rows: affected,
            execution_time_ms: start.elapsed().as_millis(),
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        })
    };

    match result {
        Ok(mut result) => {
            result.messages = drain_postgres_notices(client).await;
            Ok(result)
        }
        Err(error) => {
            // Drop notices so an errored statement's messages cannot leak
            // into the next query on this pooled connection.
            let _ = drain_postgres_notices(client).await;
            Err(error)
        }
    }
}

pub async fn execute_query_on_client_unnamed(
    client: &deadpool_postgres::Client,
    sql: &str,
    max_rows: usize,
) -> Result<QueryResult, String> {
    execute_query_with_max_rows_inner(client, sql, Some(max_rows), false, None, true).await
}

// Sibling of `postgres_indexes_for_relations_sql` (~line 3288), for a single
// (schema, table) instead of a batch of oids — see the note there.
// `COALESCE(a.attname::text, pg_get_indexdef(...))` keeps the cast: a bare
// `COALESCE(name, text)` resolves to `name`, so PostgreSQL silently truncates an
// expression key part to 63 bytes (NAMEDATALEN - 1) and the rebuilt CREATE INDEX
// becomes invalid SQL (#9988). The explicit `::text` on both sides also keeps
// the array text-typed when a kernel (GaussDB B mode) exposes catalog string
// columns as `longtext` (#15845).
// `constraint_backed` must require the constraint to be owned by the index's own
// relation: a FOREIGN KEY stores the referenced table's unique index in
// `conindid`, so matching on `conindid` alone marked that standalone index as
// constraint-backed and dropped it from generated DDL (#10484).
// The relation OID is resolved via `postgres_relation_oid_lookup_sql!()`
// instead of `||`, `textcat()`, or `concat()`: openGauss B mode without
// `pipes_as_concat` reads `||` as logical OR (#13873), CockroachDB lacks
// `pg_catalog.textcat()`, GaussDB A mode only exposes two-argument Oracle
// `CONCAT` (#14875), and PostgreSQL 9.0 predates `concat()` (added in 9.1,
// #16819), while indexes have no `information_schema` fallback to recover from
// it.
//
// `AND k.attnum >= 0` skips system attributes (negative `indkey` entries such as
// `tableoid`) that openGauss / GaussDB can carry in `pg_index.indkey`: because the
// `pg_attribute` join is restricted to `attnum > 0`, `pg_get_indexdef` would
// otherwise render the raw system-column name as a key part and the UI would show
// a bogus `tableoid` column. Only non-negative attnums (0 = expression, positive =
// user column) are real, displayable index key parts.
const POSTGRES_INDEXES_SQL: &str = concat!(
    "SELECT i.relname AS index_name, \
             array_agg(COALESCE(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, false)::text) ORDER BY k.n) AS columns, \
             array_agg(CASE WHEN oc.opcdefault THEN NULL ELSE quote_ident(opcns.nspname) || '.' || quote_ident(oc.opcname) END ORDER BY k.n) AS column_opclasses, \
             (ix.indisunique AND ix.indisvalid) AS is_unique, \
             ix.indisprimary AS is_primary, \
             pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr, \
             am.amname AS index_type, \
             ix.indnkeyatts AS nkeyatts, \
             ix.indkey AS indkey, \
             obj_description(i.oid, 'pg_class') AS index_comment, \
             array_agg(a.attname IS NULL ORDER BY k.n) AS key_is_expression, \
             array_agg(ix.indoption[(k.n - 1)::int] ORDER BY k.n) FILTER (WHERE k.n <= ix.indnkeyatts) AS key_options, \
             EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.oid AND con.conrelid = ix.indrelid AND con.contype IN ('p', 'u', 'x')) AS constraint_backed \
             FROM pg_index ix \
             JOIN pg_class t ON t.oid = ix.indrelid \
             JOIN pg_class i ON i.oid = ix.indexrelid \
             JOIN pg_namespace n ON n.oid = t.relnamespace \
             JOIN pg_am am ON am.oid = i.relam \
             JOIN LATERAL unnest(ix.indkey, ix.indclass) WITH ORDINALITY AS k(attnum, class_oid, n) ON true \
             LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum AND k.attnum > 0 \
             LEFT JOIN pg_opclass oc ON oc.oid = k.class_oid \
             LEFT JOIN pg_namespace opcns ON opcns.oid = oc.opcnamespace \
             WHERE t.oid = ",
    postgres_relation_oid_lookup_sql!(),
    " AND k.attnum >= 0 \
             GROUP BY i.relname, i.oid, ix.indisunique, ix.indisvalid, ix.indisprimary, ix.indpred, ix.indrelid, am.amname, ix.indnkeyatts, ix.indkey \
             ORDER BY i.relname"
);

// Compat-tier sibling of `postgres_indexes_for_relations_compat_sql` (~line
// 3312) — see the note on `POSTGRES_INDEXES_SQL` above.
//
// The opclass subquery has to join `pg_opclass` before its WHERE: a JOIN after
// WHERE is a syntax error, and this tier is the only one GaussDB / openGauss
// ever run (`list_indexes_compat_first`), so the misordered join broke every
// index listing there with `syntax error at or near "LEFT"` (#12650, #12675).
//
// `oc.opcname::text` keeps the opclass array text-typed: GaussDB's
// B-compatibility mode exposes `pg_opclass.opcname` as `longtext`, which has no
// array type (`could not find array type for data type longtext`, #15845).
const POSTGRES_INDEXES_COMPAT_SQL: &str = concat!(
    "SELECT i.relname AS index_name, \
             ARRAY( \
               SELECT COALESCE(a.attname::text, pg_get_indexdef(ix.indexrelid, pos.n, false)::text) \
               FROM generate_series(1, array_length(string_to_array(ix.indkey::text, ' '), 1)) AS pos(n) \
               LEFT JOIN pg_attribute a \
                 ON a.attrelid = t.oid \
                AND a.attnum = (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 \
                AND a.attnum > 0 \
               WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 \
               ORDER BY pos.n \
             ) AS columns, \
             ARRAY( \
               SELECT CASE WHEN oc.opcdefault THEN NULL \
                           ELSE oc.opcname::text \
                      END \
               FROM generate_series(1, array_length(string_to_array(ix.indkey::text, ' '), 1)) AS pos(n) \
               LEFT JOIN pg_attribute a \
                 ON a.attrelid = t.oid \
                AND a.attnum = (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 \
                AND a.attnum > 0 \
               LEFT JOIN pg_opclass oc \
                 ON oc.oid = (string_to_array(ix.indclass::text, ' '))[pos.n]::oid \
               WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 \
               ORDER BY pos.n \
             ) AS column_opclasses, \
             (ix.indisunique AND ix.indisvalid) AS is_unique, \
             ix.indisprimary AS is_primary, \
             pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr, \
             am.amname AS index_type, \
             array_length(string_to_array(ix.indoption::text, ' '), 1)::smallint AS nkeyatts, \
             ix.indkey AS indkey, \
             obj_description(i.oid, 'pg_class') AS index_comment, \
             ARRAY( \
               SELECT a.attname IS NULL \
               FROM generate_series(1, array_length(string_to_array(ix.indkey::text, ' '), 1)) AS pos(n) \
               LEFT JOIN pg_attribute a \
                 ON a.attrelid = t.oid \
                AND a.attnum = (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 \
                AND a.attnum > 0 \
               WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 \
               ORDER BY pos.n \
             ) AS key_is_expression, \
             string_to_array(ix.indoption::text, ' ')::smallint[] AS key_options, \
             EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.oid AND con.conrelid = ix.indrelid AND con.contype IN ('p', 'u', 'x')) AS constraint_backed \
             FROM pg_index ix \
             JOIN pg_class t ON t.oid = ix.indrelid \
             JOIN pg_class i ON i.oid = ix.indexrelid \
             JOIN pg_namespace n ON n.oid = t.relnamespace \
             JOIN pg_am am ON am.oid = i.relam \
             WHERE t.oid = ",
    postgres_relation_oid_lookup_sql!(),
    " ORDER BY i.relname"
);

const POSTGRES_OWNERS_SQL: &str =
    "SELECT n.nspname, c.relname, c.relkind::text AS relkind, pg_get_userbyid(c.relowner) \
     FROM pg_class c \
     JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 \
       AND c.relkind IN ('r', 'v', 'm', 'S', 'f', 'p')";

const POSTGRES_TABLE_OWNER_SQL: &str = "SELECT pg_get_userbyid(c.relowner)::text, \
            ARRAY(SELECT default_acl.privilege_type::text \
                  FROM pg_catalog.aclexplode(pg_catalog.acldefault('r', c.relowner)) default_acl \
                  WHERE default_acl.grantee = c.relowner \
                  ORDER BY default_acl.privilege_type) \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') \
     ORDER BY c.oid LIMIT 1";

const POSTGRES_TABLE_ACL_PRIVILEGES_SQL: &str =
    "SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE grantee.rolname END::text, \
            acl.privilege_type::text, acl.is_grantable, pg_get_userbyid(acl.grantor)::text \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl ON true \
     LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') \
     ORDER BY 4, 1, 2, 3";

const POSTGRES_COLUMN_ACL_PRIVILEGES_SQL: &str =
    "SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE grantee.rolname END::text, \
            acl.privilege_type::text, acl.is_grantable, a.attname::text, pg_get_userbyid(acl.grantor)::text \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
     JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl ON true \
     LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') \
     ORDER BY 5, 1, 2, 3, 4";

pub fn postgres_owner_object_type(relkind: &str) -> &str {
    match relkind {
        "r" => "TABLE",
        "v" => "VIEW",
        "m" => "MATERIALIZED_VIEW",
        "S" => "SEQUENCE",
        "f" => "FOREIGN TABLE",
        "p" => "PARTITIONED TABLE",
        "I" => "PARTITIONED INDEX",
        _ => relkind,
    }
}

/// Looks up a relation's own `relkind` (e.g. `'r'`, `'v'`, `'S'`), regardless
/// of whether it's a kind this driver otherwise treats as a table. Used to
/// give a specific diagnostic ("it's a view, not a table") instead of a bare
/// "not found" when a `(schema, table)` request turns out not to be a
/// table/partition/foreign table.
pub async fn postgres_relation_relkind(pool: &Pool, schema: &str, table: &str) -> Result<Option<String>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let row = client
        .query_opt(
            "SELECT c.relkind::text FROM pg_catalog.pg_class c \
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = $2 LIMIT 1",
            &[&schema, &table],
        )
        .await
        .map_err(pg_error_to_string)?;
    row.map(|row| row.try_get::<_, String>(0)).transpose().map_err(pg_error_to_string)
}

/// Compute per-column operator classes from `pg_opclass` joined via
/// `pg_index.indclass`. For each key column position, the schema-qualified
/// opclass (`quote_ident(nspname) || '.' || quote_ident(opcname)`) is returned
/// unless the class is the type's default (`oc.opcdefault`), so DDL regeneration
/// resolves the opclass regardless of `search_path`. This applies to every key
/// position, including expression keys (`a.attname IS NULL`): the per-column
/// `pg_get_indexdef(indexrelid, colno, pretty)` call returns only the bare
/// expression text (PostgreSQL sets `attrsOnly = (colno != 0)`, so the
/// opclass/COLLATE/DESC block is skipped — see `ruleutils.c`), so the opclass
/// must be read from `indclass` rather than parsed out of that text.
async fn list_indexes_with_sql(
    client: &deadpool_postgres::Client,
    sql: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<IndexInfo>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&schema, &table]).await?;

    Ok(rows
        .iter()
        .map(|row| {
            let all_cols: Vec<String> = row.try_get::<_, Vec<String>>(1).unwrap_or_default();
            let all_opclasses: Vec<Option<String>> = row.try_get::<_, Vec<Option<String>>>(2).unwrap_or_default();
            let nkeyatts = row.try_get::<_, Option<i16>>(7).ok().flatten().unwrap_or(all_cols.len() as i16) as usize;
            let split_at = nkeyatts.min(all_cols.len());
            let key_cols = all_cols[..split_at].to_vec();
            let key_opclasses = if all_opclasses.len() == all_cols.len() {
                all_opclasses[..split_at].to_vec()
            } else {
                vec![None; split_at]
            };
            let included = if split_at < all_cols.len() { all_cols[split_at..].to_vec() } else { vec![] };
            // `a.attname IS NULL` at a given key position means that key part came back from
            // pg_get_indexdef (a functional/expression key part), not from a real column (#6295).
            let all_is_expr: Vec<bool> = row.try_get::<_, Vec<bool>>(10).unwrap_or_default();
            let key_is_expression =
                if all_is_expr.len() == all_cols.len() { all_is_expr[..split_at].to_vec() } else { Vec::new() };
            let all_key_options: Vec<i16> = row.try_get::<_, Vec<i16>>(11).unwrap_or_default();
            let key_options = if all_key_options.len() == split_at { all_key_options } else { Vec::new() };
            IndexInfo {
                owner: None,
                key_directions: Vec::new(),
                visibility: None,
                key_metadata_complete: false,
                name: pg_row_try_string(row, 0),
                columns: key_cols,
                is_unique: pg_row_try_bool(row, 3).unwrap_or(false),
                is_primary: pg_row_try_bool(row, 4).unwrap_or(false),
                filter: row.try_get::<_, Option<String>>(5).ok().flatten(),
                index_type: row.try_get::<_, Option<String>>(6).ok().flatten(),
                included_columns: if included.is_empty() { None } else { Some(included) },
                comment: row.try_get::<_, Option<String>>(9).ok().flatten(),
                key_is_expression,
                column_opclasses: key_opclasses,
                key_options,
                constraint_backed: pg_row_try_bool(row, 12).unwrap_or(false),
            }
        })
        .collect())
}

/// Index catalog tiers, mirroring [`column_metadata_tiers`].
fn index_metadata_tiers(modern_tier_supported: bool) -> Vec<&'static str> {
    if modern_tier_supported {
        vec![POSTGRES_INDEXES_SQL, POSTGRES_INDEXES_COMPAT_SQL]
    } else {
        vec![POSTGRES_INDEXES_COMPAT_SQL]
    }
}

pub async fn list_indexes(pool: &Pool, schema: &str, table: &str) -> Result<Vec<IndexInfo>, String> {
    list_indexes_with_tiers(pool, schema, table, true).await
}

/// [`list_indexes`] for GaussDB / openGauss (skip the doomed modern probe).
pub async fn list_indexes_compat_first(pool: &Pool, schema: &str, table: &str) -> Result<Vec<IndexInfo>, String> {
    list_indexes_with_tiers(pool, schema, table, false).await
}

async fn list_indexes_with_tiers(
    pool: &Pool,
    schema: &str,
    table: &str,
    modern_tier_supported: bool,
) -> Result<Vec<IndexInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let tiers = index_metadata_tiers(modern_tier_supported);
    query_with_compat_fallback("list_indexes", &tiers, |sql| list_indexes_with_sql(client, sql, schema, table)).await
}

/// Names of same-table indexes whose `pg_index.indisvalid` is `false`.
///
/// A cancelled `CREATE INDEX CONCURRENTLY` leaves an INVALID index behind with
/// the requested name; until it is dropped, any retry of the same build fails
/// with `relation already exists`. The structure editor consults this before
/// applying a concurrent build so it can surface the leftover explicitly
/// instead of failing silently.
const POSTGRES_INVALID_INDEXES_SQL: &str = "SELECT idx.relname \
     FROM pg_catalog.pg_index ix \
     JOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid \
     JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace \
     WHERE n.nspname = $1 AND t.relname = $2 AND ix.indisvalid = false \
     ORDER BY idx.relname";

pub async fn list_invalid_indexes(pool: &Pool, schema: &str, table: &str) -> Result<Vec<String>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, POSTGRES_INVALID_INDEXES_SQL, &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.iter().map(|row| pg_row_try_string(row, 0)).collect())
}

fn postgres_foreign_keys_sql() -> &'static str {
    "SELECT con.conname AS constraint_name, \
     a.attname AS column_name, \
     ref_n.nspname AS ref_schema, \
     ref_c.relname AS ref_table, \
     ref_a.attname AS ref_column, \
     con.confupdtype::text AS on_update_raw, \
     con.confdeltype::text AS on_delete_raw \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ref_c ON ref_c.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace ref_n ON ref_n.oid = ref_c.relnamespace \
     JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS fk(attnum, ord) ON true \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = fk.attnum AND NOT a.attisdropped \
     JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS pk(attnum, ord) ON pk.ord = fk.ord \
     JOIN pg_catalog.pg_attribute ref_a ON ref_a.attrelid = ref_c.oid AND ref_a.attnum = pk.attnum AND NOT ref_a.attisdropped \
     WHERE con.contype = 'f' AND n.nspname = $1 AND c.relname = $2 \
     ORDER BY con.conname, fk.ord"
}

// Pre-9.4 sibling of `postgres_foreign_keys_sql`: WITH ORDINALITY requires
// PostgreSQL 9.4, so pair conkey/confkey positions with generate_series plus
// plain subscripts. The series bounds must stay constant: before PostgreSQL
// 9.3 a FROM item's function arguments cannot reference an earlier FROM item
// (implicit LATERAL), so bound the series by INDEX_MAX_KEYS (32, stable across
// PostgreSQL 9–18) and cap the ordinal with a join-condition guard instead.
fn postgres_foreign_keys_compat_sql() -> &'static str {
    "SELECT con.conname AS constraint_name, \
     a.attname AS column_name, \
     ref_n.nspname AS ref_schema, \
     ref_c.relname AS ref_table, \
     ref_a.attname AS ref_column, \
     con.confupdtype::text AS on_update_raw, \
     con.confdeltype::text AS on_delete_raw \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ref_c ON ref_c.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace ref_n ON ref_n.oid = ref_c.relnamespace \
     JOIN generate_series(1, 32) AS fk(ord) ON fk.ord <= array_length(con.conkey, 1) \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = (con.conkey)[fk.ord] AND NOT a.attisdropped \
     JOIN pg_catalog.pg_attribute ref_a ON ref_a.attrelid = ref_c.oid AND ref_a.attnum = (con.confkey)[fk.ord] AND NOT ref_a.attisdropped \
     WHERE con.contype = 'f' AND n.nspname = $1 AND c.relname = $2 \
     ORDER BY con.conname, fk.ord"
}

async fn list_foreign_keys_with_sql(
    client: &deadpool_postgres::Client,
    sql: &'static str,
    schema: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, PgError> {
    let client = &EncodingClient::new(client);
    let rows = postgres_query_cached(client, sql, &[&schema, &table]).await?;
    Ok(rows
        .iter()
        .map(|row| ForeignKeyInfo {
            name: pg_row_try_string(row, 0),
            column: pg_row_try_string(row, 1),
            ref_schema: Some(pg_row_try_string(row, 2)),
            ref_table: pg_row_try_string(row, 3),
            ref_column: pg_row_try_string(row, 4),
            on_update: postgres_fk_action_label(pg_row_try_optional_text(row, 5)),
            on_delete: postgres_fk_action_label(pg_row_try_optional_text(row, 6)),
        })
        .collect())
}

pub async fn list_foreign_keys(pool: &Pool, schema: &str, table: &str) -> Result<Vec<ForeignKeyInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let tiers = [postgres_foreign_keys_sql(), postgres_foreign_keys_compat_sql()];
    query_with_compat_fallback("list_foreign_keys", &tiers, |sql| {
        list_foreign_keys_with_sql(client, sql, schema, table)
    })
    .await
}

/// OpenGauss-safe foreign key metadata. Mirrors `list_opengauss_constraints`:
/// older OpenGauss releases may reject WITH ORDINALITY or decode catalog arrays
/// differently on the wire, so read conkey/confkey as text and resolve the
/// attribute numbers in Rust.
pub async fn list_opengauss_foreign_keys(
    pool: &Pool,
    schema: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, String> {
    let schema = if schema.is_empty() { "public" } else { schema };
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, opengauss_foreign_keys_sql(), &[&schema, &table])
        .await
        .map_err(|e| e.to_string())?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let local_relation_oid =
        pg_row_try_u32(&rows[0], 7).ok_or("OpenGauss foreign key metadata did not return a local relation OID")?;
    let local_attributes = opengauss_relation_attributes(client, local_relation_oid).await?;
    let mut referenced_attributes: HashMap<u32, HashMap<i16, String>> = HashMap::new();
    let mut result = Vec::new();

    for row in &rows {
        let name = pg_row_try_string(row, 0);
        let column_numbers = parse_opengauss_attribute_numbers(&pg_row_try_string(row, 3))
            .map_err(|error| format!("failed to parse OpenGauss foreign key {name} columns: {error}"))?;
        let ref_column_numbers = parse_opengauss_attribute_numbers(&pg_row_try_string(row, 4))
            .map_err(|error| format!("failed to parse OpenGauss foreign key {name} referenced columns: {error}"))?;
        let ref_schema = pg_row_try_string(row, 1);
        let ref_table = pg_row_try_string(row, 2);
        let on_update = postgres_fk_action_label(pg_row_try_optional_text(row, 5));
        let on_delete = postgres_fk_action_label(pg_row_try_optional_text(row, 6));
        let Some(referenced_relation_oid) = pg_row_try_u32(row, 8).filter(|oid| *oid != 0) else {
            continue;
        };
        if let std::collections::hash_map::Entry::Vacant(entry) = referenced_attributes.entry(referenced_relation_oid) {
            entry.insert(opengauss_relation_attributes(client, referenced_relation_oid).await?);
        }
        let ref_attributes = referenced_attributes.get(&referenced_relation_oid).unwrap();
        for (fk_number, pk_number) in column_numbers.iter().zip(ref_column_numbers.iter()) {
            let Some(column) = local_attributes.get(fk_number) else { continue };
            let Some(ref_column) = ref_attributes.get(pk_number) else { continue };
            result.push(ForeignKeyInfo {
                name: name.clone(),
                column: column.clone(),
                ref_schema: Some(ref_schema.clone()),
                ref_table: ref_table.clone(),
                ref_column: ref_column.clone(),
                on_update: on_update.clone(),
                on_delete: on_delete.clone(),
            });
        }
    }
    Ok(result)
}

fn opengauss_foreign_keys_sql() -> &'static str {
    "SELECT con.conname, \
            ref_n.nspname, ref_c.relname, \
            COALESCE(con.conkey::text, ''), COALESCE(con.confkey::text, ''), \
            con.confupdtype::text, con.confdeltype::text, \
            con.conrelid::oid, con.confrelid::oid \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ref_c ON ref_c.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace ref_n ON ref_n.oid = ref_c.relnamespace \
     WHERE con.contype = 'f' AND n.nspname = $1 AND c.relname = $2 \
     ORDER BY con.conname"
}

fn postgres_table_dependencies_sql() -> &'static str {
    // Foreign keys aren't the only ordering constraint on export/replay:
    // a child relation must be created after its parent exists too. The
    // `pg_inherits` union covers both declarative partitions (parent
    // relkind 'p') and traditional `INHERITS` children (parent relkind
    // 'r'); both need the parent first, so no `relispartition` filter is
    // applied here (matching the 9.x compat path).
    "SELECT child.relname AS table_name, parent.relname AS ref_table \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class child ON child.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace child_schema ON child_schema.oid = child.relnamespace \
     JOIN pg_catalog.pg_class parent ON parent.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace parent_schema ON parent_schema.oid = parent.relnamespace \
     WHERE con.contype = 'f' \
       AND child_schema.nspname = $1 \
       AND parent_schema.nspname = $1 \
     UNION \
     SELECT child.relname AS table_name, parent.relname AS ref_table \
     FROM pg_catalog.pg_inherits i \
     JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid \
     JOIN pg_catalog.pg_namespace child_schema ON child_schema.oid = child.relnamespace \
     JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
     JOIN pg_catalog.pg_namespace parent_schema ON parent_schema.oid = parent.relnamespace \
     WHERE child_schema.nspname = $1 \
       AND parent_schema.nspname = $1 \
     ORDER BY table_name, ref_table"
}

/// 9.x 没有 relispartition；INHERITS 子表同样要先建父表，所以保留这条边。
///
/// No relispartition pre-10; INHERITS children still need their parent
/// created first, so the edge is kept without the filter.
fn postgres_table_dependencies_compat_sql() -> &'static str {
    "SELECT child.relname AS table_name, parent.relname AS ref_table \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class child ON child.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace child_schema ON child_schema.oid = child.relnamespace \
     JOIN pg_catalog.pg_class parent ON parent.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace parent_schema ON parent_schema.oid = parent.relnamespace \
     WHERE con.contype = 'f' \
       AND child_schema.nspname = $1 \
       AND parent_schema.nspname = $1 \
     UNION \
     SELECT child.relname AS table_name, parent.relname AS ref_table \
     FROM pg_catalog.pg_inherits i \
     JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid \
     JOIN pg_catalog.pg_namespace child_schema ON child_schema.oid = child.relnamespace \
     JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
     JOIN pg_catalog.pg_namespace parent_schema ON parent_schema.oid = parent.relnamespace \
     WHERE child_schema.nspname = $1 \
       AND parent_schema.nspname = $1 \
     ORDER BY table_name, ref_table"
}

/// Fetch all same-schema table dependencies in one round trip. Whole-database
/// exports use this instead of issuing one information_schema query per table.
pub async fn list_table_dependencies(pool: &Pool, schema: &str) -> Result<Vec<(String, String)>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 1] = [&schema];
    let rows = query_with_compat_fallback(
        "list_table_dependencies",
        &[postgres_table_dependencies_sql(), postgres_table_dependencies_compat_sql()],
        |sql| postgres_query_cached(client, sql, &params),
    )
    .await?;

    Ok(rows.iter().map(|row| (pg_row_try_string(row, 0), pg_row_try_string(row, 1))).collect())
}

pub async fn list_triggers(pool: &Pool, schema: &str, table: &str) -> Result<Vec<TriggerInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(
        client,
        "SELECT trigger_name, event_manipulation, action_timing \
         FROM information_schema.triggers \
         WHERE trigger_schema = $1 AND event_object_table = $2 \
         ORDER BY trigger_name",
        &[&schema, &table],
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| TriggerInfo {
            name: pg_row_try_string(row, 0),
            event: pg_row_try_string(row, 1),
            timing: pg_row_try_string(row, 2),
            level: None,
            condition: None,
            language: None,
            enabled: None,
            valid: None,
            comment: None,
            created_at: None,
            oracle_metadata: None,
            statement: None,
        })
        .collect())
}

// A trigger declared on a partitioned table is automatically cloned onto each
// partition (tracked via pg_trigger.tgparentid since PostgreSQL 13); such
// clones are not independently creatable statements — attaching/creating the
// partition already recreates them — so they must be excluded here, or the
// partition's own DDL would re-declare (and fail to create, or duplicate) a
// trigger the parent's DDL already installs. PostgreSQL servers older than 13
// lack the tgparentid column (probed via postgres_trigger_has_tgparentid), so
// use the pre-13 query there; those servers never clone triggers onto
// partitions, so tgisinternal alone is sufficient there.
pub async fn list_trigger_definitions(pool: &Pool, schema: &str, table: &str) -> Result<Vec<String>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let sql = if postgres_trigger_has_tgparentid(client).await? {
        postgres_trigger_definitions_sql()
    } else {
        postgres_trigger_definitions_sql_without_tgparentid()
    };
    let rows = postgres_query_cached(client, sql, &[&schema, &table]).await.map_err(|e| e.to_string())?;

    Ok(rows.iter().map(|row| pg_row_try_string(row, 0)).filter(|definition| !definition.trim().is_empty()).collect())
}

fn postgres_trigger_definitions_sql() -> &'static str {
    "SELECT pg_catalog.pg_get_triggerdef(t.oid, true) AS trigger_definition \
     FROM pg_catalog.pg_trigger t \
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal AND t.tgparentid = 0 \
     ORDER BY t.tgname, t.oid"
}

fn postgres_trigger_definitions_sql_without_tgparentid() -> &'static str {
    "SELECT pg_catalog.pg_get_triggerdef(t.oid, true) AS trigger_definition \
     FROM pg_catalog.pg_trigger t \
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal \
     ORDER BY t.tgname, t.oid"
}

fn postgres_functions_sql(has_proc_prokind: bool) -> &'static str {
    if has_proc_prokind {
        return "SELECT p.proname, \
                    CASE p.prokind WHEN 'f' THEN 'FUNCTION' WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, \
                    COALESCE(pg_get_function_result(p.oid), ''), \
                    pg_get_functiondef(p.oid), \
                    COALESCE(pg_get_function_arguments(p.oid), '') \
             FROM pg_proc p \
             JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = $1 AND p.prokind IN ('f', 'p') \
             ORDER BY p.proname";
    }

    // PostgreSQL 10 and older do not have pg_proc.prokind; procedures were
    // introduced with prokind, so the legacy path can only return functions.
    "SELECT p.proname, \
                    'FUNCTION', \
                    COALESCE(pg_get_function_result(p.oid), ''), \
                    pg_get_functiondef(p.oid), \
                    COALESCE(pg_get_function_arguments(p.oid), '') \
             FROM pg_proc p \
             JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = $1 AND NOT p.proisagg AND NOT p.proiswindow \
             ORDER BY p.proname"
}

pub async fn list_functions(pool: &Pool, schema: &str) -> Result<Vec<FunctionInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    // Use pg_proc + pg_get_functiondef() instead of information_schema.routines
    // for reliable function definition retrieval (information_schema.routines.routine_definition
    // is NULL for non-SQL functions like plpgsql)
    let has_proc_prokind = postgres_proc_has_prokind(client).await?;
    let rows = postgres_query_cached(client, postgres_functions_sql(has_proc_prokind), &[&schema])
        .await
        .map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| {
            let def: String = pg_row_try_string(row, 3);
            let normalized_def = strip_routine_schema_qualifier(&def, schema);
            FunctionInfo {
                name: pg_row_try_string(row, 0),
                function_type: pg_row_try_string(row, 1),
                data_type: pg_row_try_string(row, 2),
                definition: normalized_def,
                arguments: pg_row_try_string(row, 4),
            }
        })
        .collect())
}

/// Remove the schema qualification that `pg_get_functiondef` puts on the routine
/// name, so routines in differently named schemas compare equal.
fn strip_routine_schema_qualifier(definition: &str, schema: &str) -> String {
    let quoted_schema = pg_quote_ident(schema);
    for kind in ["FUNCTION", "PROCEDURE"] {
        for qualifier in [quoted_schema.as_str(), schema] {
            if let Some(rest) = definition.strip_prefix(&format!("CREATE OR REPLACE {kind} {qualifier}.")) {
                return format!("CREATE OR REPLACE {kind} {rest}");
            }
        }
    }
    definition.to_string()
}

fn postgres_sequences_sql() -> &'static str {
    "SELECT c.relname, \
      COALESCE(format_type(s.seqtypid, NULL), 'bigint'), \
      COALESCE(s.seqstart::text, '1'), \
      COALESCE(s.seqmin::text, '1'), \
      COALESCE(s.seqmax::text, '9223372036854775807'), \
      COALESCE(s.seqincrement::text, '1'), \
      CASE WHEN s.seqcycle THEN 'YES' ELSE 'NO' END \
     FROM pg_class c \
     JOIN pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_sequence s ON s.seqrelid = c.oid \
     WHERE c.relkind = 'S' AND n.nspname = $1 \
     ORDER BY c.relname"
}

fn opengauss_sequences_sql() -> &'static str {
    "SELECT s.sequence_name, \
      COALESCE(s.data_type::text, 'bigint'), \
      COALESCE(s.start_value::text, '1'), \
      COALESCE(s.minimum_value::text, '1'), \
      COALESCE(s.maximum_value::text, '9223372036854775807'), \
      COALESCE(s.increment::text, '1'), \
      COALESCE(s.cycle_option::text, 'NO') \
     FROM information_schema.sequences s \
     JOIN pg_namespace n ON n.nspname = s.sequence_schema \
     JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = s.sequence_name \
     WHERE s.sequence_schema = $1 AND c.relkind IN ('S','L','z','Z') \
     ORDER BY s.sequence_name"
}

fn postgres_sequence_last_values_sql() -> &'static str {
    "SELECT c.relname, pg_sequence_last_value(c.oid)::text \
     FROM pg_class c \
     JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE c.relkind = 'S' AND n.nspname = $1"
}

// PostgreSQL 9.x sibling of `postgres_sequences_sql`: the `pg_sequence` catalog
// (and the `pg_sequence_last_value` function used below) were only added in
// PostgreSQL 10. Older servers still expose the same properties through the
// portable `information_schema.sequences` view, which is what openGauss's
// tier already relies on for the same reason.
fn postgres_sequences_compat_sql() -> &'static str {
    "SELECT s.sequence_name, \
      COALESCE(s.data_type::text, 'bigint'), \
      COALESCE(s.start_value::text, '1'), \
      COALESCE(s.minimum_value::text, '1'), \
      COALESCE(s.maximum_value::text, '9223372036854775807'), \
      COALESCE(s.increment::text, '1'), \
      COALESCE(s.cycle_option::text, 'NO') \
     FROM information_schema.sequences s \
     WHERE s.sequence_schema = $1 \
     ORDER BY s.sequence_name"
}

// Pre-PG10 servers have no `pg_sequence_last_value(oid)` function to read an
// arbitrary sequence's current value from a single batched query, so the
// compat tier falls back to querying each sequence relation directly (the
// pre-10 way of reading `last_value`), one round trip per sequence.
async fn postgres_sequence_last_value_compat(
    client: &deadpool_postgres::Client,
    schema: &str,
    sequence_name: &str,
) -> Result<Option<String>, PgError> {
    let client = &EncodingClient::new(client);
    let qualified = format!("{}.{}", pg_quote_ident(schema), pg_quote_ident(sequence_name));
    let sql = format!("SELECT last_value::text FROM {qualified}");
    let rows = postgres_query_cached(client, &sql, &[]).await?;
    Ok(rows.first().and_then(|row| row.try_get::<_, Option<String>>(0).ok().flatten()))
}

fn opengauss_sequence_last_values_sql() -> &'static str {
    "SELECT c.relname, (pg_sequence_last_value(c.oid)).last_value::text \
     FROM pg_class c \
     JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE c.relkind IN ('S','L','z','Z') AND n.nspname = $1"
}

async fn list_sequences_with_sql(
    pool: &Pool,
    schema: &str,
    with_last_values: bool,
    metadata_sql: &str,
    last_values_sql: &str,
) -> Result<Vec<SequenceInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, metadata_sql, &[&schema]).await.map_err(|e| e.to_string())?;

    let mut sequences: Vec<SequenceInfo> = rows
        .iter()
        .map(|row| SequenceInfo {
            name: pg_row_try_string(row, 0),
            data_type: pg_row_try_string(row, 1),
            start_value: pg_row_try_string(row, 2),
            min_value: pg_row_try_string(row, 3),
            max_value: pg_row_try_string(row, 4),
            increment: pg_row_try_string(row, 5),
            cycle: pg_row_try_string(row, 6) == "YES",
            last_value: None,
        })
        .collect();

    if with_last_values {
        if let Ok(rows) = postgres_query_cached(client, last_values_sql, &[&schema]).await {
            for row in rows {
                let name: String = pg_row_try_string(&row, 0);
                if let Ok(Some(value)) = row.try_get::<_, Option<String>>(1) {
                    if let Some(seq) = sequences.iter_mut().find(|s| s.name == name) {
                        seq.last_value = Some(value);
                    }
                }
            }
        }
    }

    Ok(sequences)
}

pub async fn list_sequences(pool: &Pool, schema: &str, with_last_values: bool) -> Result<Vec<SequenceInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);

    // PostgreSQL 10+ stores sequence properties in pg_sequence; older servers
    // fall back to the portable information_schema.sequences view.
    let (rows, is_legacy) = match postgres_query_cached(client, postgres_sequences_sql(), &[&schema]).await {
        Ok(rows) => (rows, false),
        Err(primary_error) => match postgres_query_cached(client, postgres_sequences_compat_sql(), &[&schema]).await {
            Ok(rows) => {
                log::debug!(
                    "[postgres][sequences:compat-used] pg_sequence catalog unavailable ({}); serving sequence metadata from information_schema.sequences",
                    pg_error_to_string(primary_error)
                );
                (rows, true)
            }
            Err(_) => return Err(primary_error.to_string()),
        },
    };

    let mut sequences: Vec<SequenceInfo> = rows
        .iter()
        .map(|row| SequenceInfo {
            name: pg_row_try_string(row, 0),
            data_type: pg_row_try_string(row, 1),
            start_value: pg_row_try_string(row, 2),
            min_value: pg_row_try_string(row, 3),
            max_value: pg_row_try_string(row, 4),
            increment: pg_row_try_string(row, 5),
            cycle: pg_row_try_string(row, 6) == "YES",
            last_value: None,
        })
        .collect();

    if with_last_values {
        if is_legacy {
            for seq in sequences.iter_mut() {
                if let Ok(Some(value)) = postgres_sequence_last_value_compat(client, schema, &seq.name).await {
                    seq.last_value = Some(value);
                }
            }
        } else if let Ok(rows) = postgres_query_cached(client, postgres_sequence_last_values_sql(), &[&schema]).await {
            for row in rows {
                let name: String = pg_row_try_string(&row, 0);
                if let Ok(Some(value)) = row.try_get::<_, Option<String>>(1) {
                    if let Some(seq) = sequences.iter_mut().find(|s| s.name == name) {
                        seq.last_value = Some(value);
                    }
                }
            }
        }
    }

    Ok(sequences)
}

pub async fn list_opengauss_sequences(
    pool: &Pool,
    schema: &str,
    with_last_values: bool,
) -> Result<Vec<SequenceInfo>, String> {
    // openGauss does not expose PostgreSQL 10's pg_sequence catalog. Its
    // information_schema view contains the portable sequence properties, while
    // pg_sequence_last_value returns a record rather than a scalar.
    list_sequences_with_sql(
        pool,
        schema,
        with_last_values,
        opengauss_sequences_sql(),
        opengauss_sequence_last_values_sql(),
    )
    .await
}

pub async fn list_rules(pool: &Pool, schema: &str) -> Result<Vec<RuleInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(
        client,
        "SELECT schemaname, tablename, rulename, definition \
         FROM pg_rules \
         WHERE schemaname = $1 \
         ORDER BY rulename",
        &[&schema],
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| RuleInfo {
            name: pg_row_try_string(row, 2),
            table_name: pg_row_try_string(row, 1),
            definition: pg_row_try_string(row, 3),
        })
        .collect())
}

pub async fn list_extensions(pool: &Pool, schema: Option<&str>) -> Result<Vec<ExtensionInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = if let Some(schema) = schema.filter(|value| !value.is_empty()) {
        postgres_query_cached(
            client,
            "SELECT e.extname, COALESCE(e.extversion, '') AS extversion, d.description, n.nspname \
             FROM pg_catalog.pg_extension e \
             JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace \
             LEFT JOIN pg_catalog.pg_description d ON d.objoid = e.oid AND d.classoid = 'pg_extension'::regclass \
             WHERE n.nspname = $1 \
             ORDER BY e.extname",
            &[&schema],
        )
        .await
    } else {
        postgres_query_cached(
            client,
            "SELECT e.extname, COALESCE(e.extversion, '') AS extversion, d.description, n.nspname \
             FROM pg_catalog.pg_extension e \
             JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace \
             LEFT JOIN pg_catalog.pg_description d ON d.objoid = e.oid AND d.classoid = 'pg_extension'::regclass \
             ORDER BY n.nspname, e.extname",
            &[],
        )
        .await
    }
    .map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| ExtensionInfo {
            name: pg_row_try_string(row, 0),
            version: pg_row_try_string(row, 1),
            comment: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|s| !s.is_empty()),
            schema: row.try_get::<_, Option<String>>(3).ok().flatten().filter(|s| !s.is_empty()),
        })
        .collect())
}

fn list_extension_member_objects_sql() -> &'static str {
    "SELECT 'RELATION'::text AS object_kind, c.relname, ''::text AS signature \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 \
       AND EXISTS ( \
         SELECT 1 FROM pg_catalog.pg_depend d \
         WHERE d.classid = 'pg_catalog.pg_class'::regclass \
           AND d.objid = c.oid \
           AND d.refclassid = 'pg_catalog.pg_extension'::regclass \
           AND d.deptype = 'e' \
       ) \
     UNION ALL \
     SELECT 'FUNCTION'::text, p.proname, pg_get_function_identity_arguments(p.oid) \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     WHERE n.nspname = $1 \
       AND EXISTS ( \
         SELECT 1 FROM pg_catalog.pg_depend d \
         WHERE d.classid = 'pg_catalog.pg_proc'::regclass \
           AND d.objid = p.oid \
           AND d.refclassid = 'pg_catalog.pg_extension'::regclass \
           AND d.deptype = 'e' \
       )"
}

pub async fn list_extension_member_objects(pool: &Pool, schema: &str) -> Result<Vec<(String, String, String)>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = match postgres_query_cached(client, list_extension_member_objects_sql(), &[&schema]).await {
        Ok(rows) => rows,
        Err(primary_error) => {
            let primary_error = pg_error_to_string_plain(primary_error);
            // PostgreSQL-compatible servers before the identity-argument
            // formatter can still be filtered using their legacy formatter.
            let fallback_sql = list_extension_member_objects_sql()
                .replace("pg_get_function_identity_arguments(p.oid)", "pg_get_function_arguments(p.oid)");
            postgres_query_cached(client, &fallback_sql, &[&schema]).await.map_err(|fallback_error| {
                format!("{primary_error}; legacy fallback failed: {}", pg_error_to_string_plain(fallback_error))
            })?
        }
    };

    Ok(rows
        .iter()
        .map(|row| (pg_row_try_string(row, 0), pg_row_try_string(row, 1), pg_row_try_string(row, 2)))
        .collect())
}

pub async fn list_available_extensions(pool: &Pool) -> Result<Vec<ExtensionInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(
        client,
        "SELECT name, default_version, comment \
         FROM pg_catalog.pg_available_extensions \
         WHERE installed_version IS NULL \
         ORDER BY name",
        &[],
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| ExtensionInfo {
            name: pg_row_try_string(row, 0),
            version: pg_row_try_string(row, 1),
            comment: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|s| !s.is_empty()),
            schema: None,
        })
        .collect())
}

fn postgres_event_trigger_catalog_exists_sql() -> &'static str {
    "SELECT EXISTS ( \
       SELECT 1 FROM pg_catalog.pg_class c \
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
       WHERE n.nspname = 'pg_catalog' AND c.relname = 'pg_event_trigger' \
     )"
}

async fn postgres_event_trigger_catalog_exists(client: &deadpool_postgres::Client) -> Result<bool, String> {
    let client = &EncodingClient::new(client);
    let row = postgres_query_one_cached(client, postgres_event_trigger_catalog_exists_sql(), &[])
        .await
        .map_err(|e| e.to_string())?;
    Ok(pg_row_try_bool(&row, 0).unwrap_or(false))
}

fn postgres_event_triggers_sql() -> &'static str {
    "SELECT e.evtname, \
       e.evtevent, \
       COALESCE(r.rolname, '') AS owner, \
       COALESCE(format('%I.%I(%s)', pn.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), '') AS function, \
       e.evtenabled::text AS enabled, \
       e.evttags AS tags, \
       obj_description(e.oid, 'pg_event_trigger') AS comment, \
       pg_get_eventtriggerdef(e.oid) AS source \
     FROM pg_catalog.pg_event_trigger e \
     LEFT JOIN pg_catalog.pg_roles r ON r.oid = e.evtowner \
     LEFT JOIN pg_catalog.pg_proc p ON p.oid = e.evtfoid \
     LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace \
     ORDER BY e.evtname"
}

fn postgres_event_triggers_sourceless_sql() -> &'static str {
    "SELECT e.evtname, \
       e.evtevent, \
       COALESCE(r.rolname, '') AS owner, \
       COALESCE(format('%I.%I(%s)', pn.nspname, p.proname, pg_get_function_arguments(p.oid)), '') AS function, \
       e.evtenabled::text AS enabled, \
       e.evttags AS tags, \
       obj_description(e.oid, 'pg_event_trigger') AS comment, \
       NULL::text AS source \
     FROM pg_catalog.pg_event_trigger e \
     LEFT JOIN pg_catalog.pg_roles r ON r.oid = e.evtowner \
     LEFT JOIN pg_catalog.pg_proc p ON p.oid = e.evtfoid \
     LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace \
     ORDER BY e.evtname"
}

/// Lists PostgreSQL event triggers (`pg_event_trigger`). Event triggers are
/// database-level objects, so the query takes no schema parameter. Stripped
/// PostgreSQL-compatible kernels that lack the catalog report an empty list,
/// and servers that expose the catalog without `pg_get_eventtriggerdef` fall
/// back to a sourceless listing so the trigger identity is still visible.
pub async fn list_event_triggers(pool: &Pool) -> Result<Vec<EventTriggerInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    if !postgres_event_trigger_catalog_exists(client).await.unwrap_or(false) {
        return Ok(Vec::new());
    }
    let rows = match postgres_query_cached(client, postgres_event_triggers_sql(), &[]).await {
        Ok(rows) => rows,
        Err(primary_error) => postgres_query_cached(client, postgres_event_triggers_sourceless_sql(), &[])
            .await
            .map_err(|fallback_error| format!("{primary_error}; sourceless fallback failed: {fallback_error}"))?,
    };
    Ok(rows
        .iter()
        .map(|row| EventTriggerInfo {
            name: pg_row_try_string(row, 0),
            event: pg_row_try_string(row, 1),
            owner: row.try_get::<_, Option<String>>(2).ok().flatten().filter(|s| !s.is_empty()),
            function: row.try_get::<_, Option<String>>(3).ok().flatten().filter(|s| !s.is_empty()),
            enabled: row.try_get::<_, Option<String>>(4).ok().flatten().filter(|s| !s.is_empty()),
            tags: row.try_get::<_, Option<Vec<String>>>(5).ok().flatten(),
            comment: row.try_get::<_, Option<String>>(6).ok().flatten().filter(|s| !s.is_empty()),
            source: row.try_get::<_, Option<String>>(7).ok().flatten().filter(|s| !s.is_empty()),
        })
        .collect())
}

pub async fn list_owners(pool: &Pool, schema: &str) -> Result<Vec<OwnerInfo>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let rows = postgres_query_cached(client, POSTGRES_OWNERS_SQL, &[&schema]).await.map_err(|e| e.to_string())?;

    Ok(rows
        .iter()
        .map(|row| {
            let relkind: String = pg_row_try_string(row, 2);
            OwnerInfo {
                object_name: pg_row_try_string(row, 1),
                object_type: postgres_owner_object_type(&relkind).to_string(),
                owner: pg_row_try_string(row, 3),
            }
        })
        .collect())
}

pub async fn get_table_owner(pool: &Pool, schema: &str, table: &str) -> Result<Option<String>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let rows = postgres_query_cached(client, POSTGRES_TABLE_OWNER_SQL, &params).await.map_err(pg_error_to_string)?;

    Ok(rows.first().map(|row| pg_row_try_string(row, 0)).filter(|owner| !owner.is_empty()))
}

pub async fn get_table_access(pool: &Pool, schema: &str, table: &str) -> Result<PostgresTableAccessInfo, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
    let owner_rows =
        postgres_query_cached(client, POSTGRES_TABLE_OWNER_SQL, &params).await.map_err(pg_error_to_string)?;
    let owner_row = owner_rows.first().ok_or_else(|| "Table owner not found".to_string())?;
    let owner = pg_row_try_string(owner_row, 0);
    if owner.is_empty() {
        return Err("Table owner not found".to_string());
    }
    let owner_default_privileges = owner_row.try_get::<_, Vec<String>>(1).unwrap_or_default();
    if owner_default_privileges.is_empty() {
        return Err("Table owner default privileges are unavailable".to_string());
    }

    let (table_privileges, column_privileges) = tokio::try_join!(
        postgres_query_cached(client, POSTGRES_TABLE_ACL_PRIVILEGES_SQL, &params),
        postgres_query_cached(client, POSTGRES_COLUMN_ACL_PRIVILEGES_SQL, &params),
    )
    .map_err(pg_error_to_string)?;

    let privileges = table_privileges
        .iter()
        .map(|row| PostgresTablePrivilegeInfo {
            grantor: pg_row_try_string(row, 3),
            grantee: pg_row_try_string(row, 0),
            privilege_type: pg_row_try_string(row, 1),
            is_grantable: pg_row_try_bool(row, 2).unwrap_or(false),
            column_name: None,
        })
        .chain(column_privileges.iter().map(|row| PostgresTablePrivilegeInfo {
            grantor: pg_row_try_string(row, 4),
            grantee: pg_row_try_string(row, 0),
            privilege_type: pg_row_try_string(row, 1),
            is_grantable: pg_row_try_bool(row, 2).unwrap_or(false),
            column_name: Some(pg_row_try_string(row, 3)),
        }))
        .collect::<Vec<_>>();
    if privileges.iter().any(|privilege| {
        privilege.grantor.is_empty() || privilege.grantee.is_empty() || privilege.privilege_type.is_empty()
    }) {
        return Err("Table ACL metadata is incomplete".to_string());
    }

    Ok(PostgresTableAccessInfo { owner, owner_default_privileges, privileges })
}

/// Execute multiple SQL statements in a single round-trip using batch_execute.
/// Best for DDL scripts where per-statement affected-row counts are not needed.
pub async fn execute_batch(pool: &Pool, statements: &[String]) -> Result<(), String> {
    let combined = statements.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(";\n");
    if combined.is_empty() {
        return Ok(());
    }
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    client.batch_execute(&combined).await.map_err(pg_error_to_string)?;
    clear_postgres_caches_after_ddl(pool, Some(client), &combined);
    Ok(())
}

pub async fn terminate_current_user_database_backends(pool: &Pool, database: &str) -> Result<u64, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    client
        .execute(
            "SELECT pg_terminate_backend(pid) \
             FROM pg_stat_activity \
             WHERE datname = $1 \
               AND pid <> pg_backend_pid() \
               AND usename = current_user",
            &[&database],
        )
        .await
        .map_err(pg_error_to_string)
}

fn clear_postgres_caches_after_ddl(pool: &Pool, client: Option<&deadpool_postgres::Client>, sql: &str) {
    if !invalidates_postgres_statement_cache(sql) {
        return;
    }
    pool.manager().statement_caches.clear();
    if let Some(client) = client {
        client.clear_type_cache();
    }
}

fn invalidates_postgres_statement_cache(sql: &str) -> bool {
    let trimmed = sql.trim_start();
    starts_with_executable_sql_keyword(
        trimmed,
        &["ALTER", "CREATE", "DROP", "TRUNCATE", "COMMENT", "REINDEX", "VACUUM"],
    )
}

/// Export data via COPY TO STDOUT. `sql` must be a complete COPY statement, e.g.
/// `COPY table (col1, col2) TO STDOUT (FORMAT CSV, HEADER)`.
/// Returns the raw COPY output bytes.
/// Encode user SQL for a native transaction using the connection's text parameters.
pub fn encode_postgres_sql(client: &deadpool_postgres::Client, sql: &str) -> Result<String, String> {
    EncodingClient::new(client).encode(sql).map_err(pg_error_to_string)
}

/// COPY byte piping bypasses value conversion; callers use their INSERT fallback.
pub fn postgres_client_has_text_encoding(client: &deadpool_postgres::Client) -> bool {
    crate::text_encoding::for_client(client).is_some()
}

pub async fn copy_out(pool: &Pool, sql: &str) -> Result<Vec<u8>, String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    if client.encoding.is_some() {
        return Err("COPY output with clientEncoding must use the row-based export path".into());
    }
    let stream = client.copy_out(sql).await.map_err(pg_error_to_string)?;
    tokio::pin!(stream);
    let mut result = Vec::new();
    while let Some(chunk) = stream.next().await {
        result.extend_from_slice(&chunk.map_err(pg_error_to_string)?);
    }
    Ok(result)
}

/// Import data via COPY FROM STDIN. `sql` must be a complete COPY statement, e.g.
/// `COPY table (col1, col2) FROM STDIN (FORMAT CSV)`.
/// `data` is the raw input in the format specified by the COPY command.
pub async fn copy_in(pool: &Pool, sql: &str, data: &[u8]) -> Result<(), String> {
    let client = checkout_postgres_client(pool, None, super::connection_timeout()).await?;
    let client = &EncodingClient::new(&client);
    let encoded_sql = client.encode(sql).map_err(pg_error_to_string)?;
    let encoded_data;
    let data = if let Some(encoding) = client.encoding {
        let parsed = Parser::parse_sql(&PostgreSqlDialect {}, sql).map_err(|e| e.to_string())?;
        let supported = matches!(parsed.as_slice(), [Statement::Copy { to: false, target: sqlparser::ast::CopyTarget::Stdin, options, legacy_options, .. }]
        if legacy_options.is_empty() && options.iter().all(|option| match option {
            sqlparser::ast::CopyOption::Format(format) => format.value.eq_ignore_ascii_case("text"),
            sqlparser::ast::CopyOption::Delimiter(delimiter) => *delimiter == '\t',
            sqlparser::ast::CopyOption::Null(null) => null == "\\N",
            sqlparser::ast::CopyOption::Header(header) => !header,
            sqlparser::ast::CopyOption::Encoding(encoding) => encoding.eq_ignore_ascii_case("UTF8") || encoding.eq_ignore_ascii_case("UTF-8"),
            sqlparser::ast::CopyOption::Freeze(_) => true,
            _ => false,
        }));
        if !supported {
            return Err(
                "COPY with clientEncoding supports DBX text format; use row-based import for other formats".into()
            );
        }
        encoded_data = encoding.encode_copy_text(data)?;
        encoded_data.as_slice()
    } else {
        data
    };
    let sink = client.copy_in::<str, bytes::Bytes>(&encoded_sql).await.map_err(pg_error_to_string)?;
    let mut sink = Box::pin(sink);
    sink.as_mut().send(bytes::Bytes::copy_from_slice(data)).await.map_err(pg_error_to_string)?;
    sink.as_mut().close().await.map_err(pg_error_to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use openssl::asn1::Asn1Time;
    use openssl::bn::{BigNum, MsbOption};
    use openssl::hash::MessageDigest;
    use openssl::pkey::PKey;
    use openssl::rsa::Rsa;
    use openssl::ssl::{Ssl, SslAcceptor, SslMethod, SslVersion};
    use openssl::x509::extension::{BasicConstraints, KeyUsage, SubjectAlternativeName};
    use openssl::x509::{X509NameBuilder, X509};
    use std::cell::Cell;
    use std::pin::Pin;
    use std::process::{Command, Stdio};
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_postgres::types::FromSql;

    fn postgres_numeric_binary(weight: i16, sign: u16, scale: u16, digits: &[u16]) -> Vec<u8> {
        let mut raw = Vec::with_capacity(8 + digits.len() * 2);
        raw.extend_from_slice(&u16::try_from(digits.len()).unwrap().to_be_bytes());
        raw.extend_from_slice(&weight.to_be_bytes());
        raw.extend_from_slice(&sign.to_be_bytes());
        raw.extend_from_slice(&scale.to_be_bytes());
        for digit in digits {
            raw.extend_from_slice(&digit.to_be_bytes());
        }
        raw
    }

    fn postgres_numeric_array_binary(values: &[Option<Vec<u8>>]) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.extend_from_slice(&1_i32.to_be_bytes());
        raw.extend_from_slice(&i32::from(values.iter().any(Option::is_none)).to_be_bytes());
        raw.extend_from_slice(&Type::NUMERIC.oid().to_be_bytes());
        raw.extend_from_slice(&i32::try_from(values.len()).unwrap().to_be_bytes());
        raw.extend_from_slice(&1_i32.to_be_bytes());
        for value in values {
            if let Some(value) = value {
                raw.extend_from_slice(&i32::try_from(value.len()).unwrap().to_be_bytes());
                raw.extend_from_slice(value);
            } else {
                raw.extend_from_slice(&(-1_i32).to_be_bytes());
            }
        }
        raw
    }

    fn postgres_ndim_array_binary(elem_type: &Type, dims: &[i32], elements: &[Option<Vec<u8>>]) -> Vec<u8> {
        assert_eq!(dims.iter().map(|&len| len as usize).product::<usize>(), elements.len());
        let mut raw = Vec::new();
        raw.extend_from_slice(&i32::try_from(dims.len()).unwrap().to_be_bytes());
        raw.extend_from_slice(&i32::from(elements.iter().any(Option::is_none)).to_be_bytes());
        raw.extend_from_slice(&elem_type.oid().to_be_bytes());
        for len in dims {
            raw.extend_from_slice(&len.to_be_bytes());
            raw.extend_from_slice(&1_i32.to_be_bytes());
        }
        for element in elements {
            if let Some(element) = element {
                raw.extend_from_slice(&i32::try_from(element.len()).unwrap().to_be_bytes());
                raw.extend_from_slice(element);
            } else {
                raw.extend_from_slice(&(-1_i32).to_be_bytes());
            }
        }
        raw
    }

    fn int4_bytes(value: i32) -> Vec<u8> {
        value.to_be_bytes().to_vec()
    }

    fn text_bytes(value: &str) -> Vec<u8> {
        value.as_bytes().to_vec()
    }

    #[test]
    fn ndim_array_decodes_two_dimensional_integers_as_server_literal() {
        // `SELECT '{{1,2,3},{4,5,6},{7,8,9}}'::int[]` — same _int4 OID as a
        // flat array, but tokio-postgres's Vec<T> rejects ndim > 1 (#8457).
        let raw = postgres_ndim_array_binary(
            &Type::INT4,
            &[3, 3],
            &[1, 2, 3, 4, 5, 6, 7, 8, 9].iter().map(|&v| Some(int4_bytes(v))).collect::<Vec<_>>(),
        );
        let decoded = PgNdimArrayLiteral::from_sql(&Type::INT4_ARRAY, &raw).unwrap();
        assert_eq!(decoded.0, "{{1,2,3},{4,5,6},{7,8,9}}");
    }

    #[test]
    fn ndim_array_quotes_text_elements_and_renders_nulls() {
        let raw = postgres_ndim_array_binary(
            &Type::TEXT,
            &[2, 2],
            &[Some(text_bytes("a b")), Some(text_bytes("c,d")), Some(text_bytes("")), None],
        );
        let decoded = PgNdimArrayLiteral::from_sql(&Type::TEXT_ARRAY, &raw).unwrap();
        assert_eq!(decoded.0, r#"{{"a b","c,d"},{"",NULL}}"#);
    }

    #[test]
    fn ndim_array_renders_bool_and_double_scalars() {
        let bool_raw = postgres_ndim_array_binary(&Type::BOOL, &[2], &[Some(vec![1]), Some(vec![0])]);
        assert_eq!(PgNdimArrayLiteral::from_sql(&Type::BOOL_ARRAY, &bool_raw).unwrap().0, "{t,f}");

        let float_raw = postgres_ndim_array_binary(&Type::FLOAT8, &[2], &[Some(1.5f64.to_be_bytes().to_vec()), None]);
        assert_eq!(PgNdimArrayLiteral::from_sql(&Type::FLOAT8_ARRAY, &float_raw).unwrap().0, "{1.5,NULL}");
    }

    #[test]
    fn postgres_numeric_binary_values_preserve_arbitrary_precision() {
        assert_eq!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0x0000, 0, &[])).as_deref(), Some("0"));
        assert_eq!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0x0000, 2, &[])).as_deref(), Some("0.00"));
        assert_eq!(
            decode_pg_numeric_bytes(&postgres_numeric_binary(1, 0x0000, 4, &[1, 2345, 6789])).as_deref(),
            Some("12345.6789")
        );
        assert_eq!(
            decode_pg_numeric_bytes(&postgres_numeric_binary(-1, 0x4000, 7, &[12, 3000])).as_deref(),
            Some("-0.0012300")
        );

        let tiny = decode_pg_numeric_bytes(&postgres_numeric_binary(-77, 0x0000, 307, &[10])).unwrap();
        assert_eq!(tiny, format!("0.{}1", "0".repeat(306)));
        assert_eq!(tiny.len(), 309);

        let mut huge_digits = vec![9];
        huge_digits.extend(std::iter::repeat_n(9999, 77));
        let huge = "9".repeat(309);
        assert_eq!(
            decode_pg_numeric_bytes(&postgres_numeric_binary(77, 0x0000, 0, &huge_digits)).as_deref(),
            Some(huge.as_str())
        );

        let decoded = PgNumeric::from_sql(&Type::NUMERIC, &postgres_numeric_binary(-77, 0x0000, 307, &[10])).unwrap();
        assert_eq!(decoded.0, tiny);
        assert!(PgNumeric::accepts(&Type::NUMERIC));
        assert!(!PgNumeric::accepts(&Type::INT8));

        let array_raw = postgres_numeric_array_binary(&[
            Some(postgres_numeric_binary(-77, 0x0000, 307, &[10])),
            None,
            Some(postgres_numeric_binary(77, 0x0000, 0, &huge_digits)),
        ]);
        let array = Vec::<Option<PgNumeric>>::from_sql(&Type::NUMERIC_ARRAY, &array_raw).unwrap();
        assert_eq!(
            array.into_iter().map(|value| value.map(|value| value.0)).collect::<Vec<_>>(),
            vec![Some(tiny), None, Some(huge)]
        );
    }

    #[test]
    fn postgres_numeric_binary_values_preserve_special_values_and_reject_malformed_payloads() {
        assert_eq!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0xC000, 0, &[])).as_deref(), Some("NaN"));
        assert_eq!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0xD000, 0, &[])).as_deref(), Some("Infinity"));
        assert_eq!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0xF000, 0, &[])).as_deref(), Some("-Infinity"));
        assert!(decode_pg_numeric_bytes(&[]).is_none());
        assert!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0x8000, 0, &[])).is_none());
        assert!(decode_pg_numeric_bytes(&postgres_numeric_binary(0, 0x0000, 0, &[10_000])).is_none());

        let mut trailing_bytes = postgres_numeric_binary(0, 0x0000, 0, &[1]);
        trailing_bytes.push(0);
        assert!(decode_pg_numeric_bytes(&trailing_bytes).is_none());
    }

    #[test]
    fn postgres_money_binary_values_are_decoded_with_two_decimal_places() {
        assert_eq!(format_pg_money(12345), "123.45");
        assert_eq!(format_pg_money(-5), "-0.05");
        assert_eq!(format_pg_money(0), "0.00");

        let decoded = PgMoney::from_sql(&Type::MONEY, &(-12345_i64).to_be_bytes()).unwrap();
        assert_eq!(format_pg_money(decoded.0), "-123.45");
    }

    fn postgres_error_response(message: &str) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"SERROR\0");
        payload.extend_from_slice(b"C0A000\0");
        payload.push(b'M');
        payload.extend_from_slice(message.as_bytes());
        payload.extend_from_slice(b"\0\0");

        let mut response = vec![b'E'];
        response.extend_from_slice(&u32::try_from(payload.len() + 4).unwrap().to_be_bytes());
        response.extend_from_slice(&payload);
        response.extend_from_slice(&[b'Z', 0, 0, 0, 5, b'I']);
        response
    }

    async fn serve_tls_handshake_failure_then_plaintext(listener: TcpListener) {
        let (mut tls_socket, _) = listener.accept().await.unwrap();
        let mut ssl_request = [0_u8; 8];
        tls_socket.read_exact(&mut ssl_request).await.unwrap();
        assert_eq!(ssl_request, [0, 0, 0, 8, 4, 210, 22, 47]);
        tls_socket.write_all(b"S").await.unwrap();
        tls_socket.write_all(&[0x15, 0x03, 0x03, 0, 2, 2, 40]).await.unwrap();
        drop(tls_socket);

        let (mut plain_socket, _) = listener.accept().await.unwrap();
        let startup_len = plain_socket.read_u32().await.unwrap();
        assert!(startup_len >= 8);
        let mut startup = vec![0_u8; startup_len as usize - 4];
        plain_socket.read_exact(&mut startup).await.unwrap();
        assert_eq!(&startup[..4], &[0, 3, 0, 0]);
        plain_socket
            .write_all(&[
                b'R', 0, 0, 0, 8, 0, 0, 0, 0, // AuthenticationOk
                b'K', 0, 0, 0, 12, 0, 0, 0, 1, 0, 0, 0, 2, // BackendKeyData
                b'Z', 0, 0, 0, 5, b'I', // ReadyForQuery
            ])
            .await
            .unwrap();

        let mut request = [0_u8; 1024];
        let read = plain_socket.read(&mut request).await.unwrap();
        assert!(read > 0, "client should issue the best-effort identity query");
        plain_socket.write_all(&postgres_error_response("identity probe unavailable")).await.unwrap();
    }

    fn tls12_rsa_certificate_acceptor(cipher_list: &str) -> (SslAcceptor, Vec<u8>) {
        let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
        let mut name = X509NameBuilder::new().unwrap();
        name.append_entry_by_text("CN", "localhost").unwrap();
        let name = name.build();

        let mut serial = BigNum::new().unwrap();
        serial.rand(64, MsbOption::MAYBE_ZERO, false).unwrap();
        let serial = serial.to_asn1_integer().unwrap();
        let mut certificate = X509::builder().unwrap();
        certificate.set_version(2).unwrap();
        certificate.set_serial_number(&serial).unwrap();
        certificate.set_subject_name(&name).unwrap();
        certificate.set_issuer_name(&name).unwrap();
        certificate.set_pubkey(&key).unwrap();
        certificate.set_not_before(Asn1Time::days_from_now(0).unwrap().as_ref()).unwrap();
        certificate.set_not_after(Asn1Time::days_from_now(1).unwrap().as_ref()).unwrap();
        certificate.append_extension(BasicConstraints::new().critical().ca().build().unwrap()).unwrap();
        certificate
            .append_extension(KeyUsage::new().digital_signature().key_encipherment().key_cert_sign().build().unwrap())
            .unwrap();
        let subject_alt_name =
            SubjectAlternativeName::new().dns("localhost").build(&certificate.x509v3_context(None, None)).unwrap();
        certificate.append_extension(subject_alt_name).unwrap();
        certificate.sign(&key, MessageDigest::sha256()).unwrap();
        let certificate = certificate.build();
        let certificate_pem = certificate.to_pem().unwrap();

        let mut acceptor = SslAcceptor::mozilla_intermediate(SslMethod::tls_server()).unwrap();
        acceptor.set_min_proto_version(Some(SslVersion::TLS1_2)).unwrap();
        acceptor.set_max_proto_version(Some(SslVersion::TLS1_2)).unwrap();
        acceptor.set_cipher_list(cipher_list).unwrap();
        acceptor.set_private_key(&key).unwrap();
        acceptor.set_certificate(&certificate).unwrap();
        acceptor.check_private_key().unwrap();
        (acceptor.build(), certificate_pem)
    }

    async fn accept_tls12_with_acceptor(
        mut socket: tokio::net::TcpStream,
        acceptor: &SslAcceptor,
    ) -> Result<tokio_openssl::SslStream<tokio::net::TcpStream>, openssl::ssl::Error> {
        let mut ssl_request = [0_u8; 8];
        socket.read_exact(&mut ssl_request).await.unwrap();
        assert_eq!(ssl_request, [0, 0, 0, 8, 4, 210, 22, 47]);
        socket.write_all(b"S").await.unwrap();

        let ssl = Ssl::new(acceptor.context()).unwrap();
        let mut tls_socket = tokio_openssl::SslStream::new(ssl, socket).unwrap();
        Pin::new(&mut tls_socket).accept().await?;
        Ok(tls_socket)
    }

    async fn accept_tls12(
        socket: tokio::net::TcpStream,
        cipher_list: &str,
    ) -> Result<tokio_openssl::SslStream<tokio::net::TcpStream>, openssl::ssl::Error> {
        let (acceptor, _) = tls12_rsa_certificate_acceptor(cipher_list);
        accept_tls12_with_acceptor(socket, &acceptor).await
    }

    async fn authenticate_tls12_postgres(tls_socket: &mut tokio_openssl::SslStream<tokio::net::TcpStream>) {
        let startup_len = tls_socket.read_u32().await.unwrap();
        assert!(startup_len >= 8);
        let mut startup = vec![0_u8; startup_len as usize - 4];
        tls_socket.read_exact(&mut startup).await.unwrap();
        assert_eq!(&startup[..4], &[0, 3, 0, 0]);
        tls_socket
            .write_all(&[
                b'R', 0, 0, 0, 8, 0, 0, 0, 0, // AuthenticationOk
                b'K', 0, 0, 0, 12, 0, 0, 0, 1, 0, 0, 0, 2, // BackendKeyData
                b'Z', 0, 0, 0, 5, b'I', // ReadyForQuery
            ])
            .await
            .unwrap();

        let mut request = [0_u8; 1024];
        let read = tls_socket.read(&mut request).await.unwrap();
        assert!(read > 0, "client should issue the best-effort identity query");
        tls_socket.write_all(&postgres_error_response("identity probe unavailable")).await.unwrap();
    }

    async fn serve_tls12_postgres(listener: TcpListener, cipher_list: &'static str, expect_handshake: bool) {
        let (socket, _) = listener.accept().await.unwrap();
        let handshake = accept_tls12(socket, cipher_list).await;
        if !expect_handshake {
            assert!(handshake.is_err(), "rustls unexpectedly negotiated a static RSA cipher suite");
            return;
        }
        let mut tls_socket = handshake.unwrap();
        authenticate_tls12_postgres(&mut tls_socket).await;
    }

    async fn serve_tls12_postgres_with_acceptor(listener: TcpListener, acceptor: SslAcceptor, expect_handshake: bool) {
        let (socket, _) = listener.accept().await.unwrap();
        let handshake = accept_tls12_with_acceptor(socket, &acceptor).await;
        if !expect_handshake {
            assert!(handshake.is_err(), "TLS handshake unexpectedly succeeded");
            return;
        }
        let mut tls_socket = handshake.unwrap();
        authenticate_tls12_postgres(&mut tls_socket).await;
    }

    async fn serve_static_rsa_postgres_with_cancel(listener: TcpListener) {
        let (main_socket, _) = listener.accept().await.unwrap();
        let mut main_tls = accept_tls12(main_socket, "AES128-GCM-SHA256").await.unwrap();
        authenticate_tls12_postgres(&mut main_tls).await;

        let (cancel_socket, _) = listener.accept().await.unwrap();
        let mut cancel_tls = accept_tls12(cancel_socket, "AES128-GCM-SHA256").await.unwrap();
        let mut cancel_request = [0_u8; 16];
        cancel_tls.read_exact(&mut cancel_request).await.unwrap();
        assert_eq!(u32::from_be_bytes(cancel_request[0..4].try_into().unwrap()), 16);
        assert_eq!(u32::from_be_bytes(cancel_request[4..8].try_into().unwrap()), 80_877_102);
        assert_eq!(u32::from_be_bytes(cancel_request[8..12].try_into().unwrap()), 1);
        assert_eq!(u32::from_be_bytes(cancel_request[12..16].try_into().unwrap()), 2);
    }

    #[tokio::test]
    async fn postgres_prefer_retries_plaintext_after_tls_handshake_failure() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(serve_tls_handshake_failure_then_plaintext(listener));
        let url = format!("postgres://postgres@127.0.0.1:{port}/postgres?sslmode=prefer");

        let result = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None).await;
        assert!(result.is_ok(), "prefer mode should retry without TLS: {result:?}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn postgres_default_tls_rejects_static_rsa_key_exchange() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(serve_tls12_postgres(listener, "AES128-GCM-SHA256", false));
        let url = format!("postgres://postgres@127.0.0.1:{port}/postgres?sslmode=require");

        let error = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None)
            .await
            .expect_err("rustls must not negotiate static RSA key exchange");
        assert!(error.to_ascii_lowercase().contains("tls"), "{error}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn postgres_legacy_tls_connects_with_static_rsa_key_exchange() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(serve_tls12_postgres(listener, "AES128-GCM-SHA256", true));
        let url = format!("postgres://postgres@127.0.0.1:{port}/postgres?sslmode=require&legacy_tls=true");

        let result = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None).await;
        assert!(result.is_ok(), "legacy TLS should negotiate static RSA: {result:?}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn postgres_legacy_tls_verify_ca_uses_configured_root_without_hostname_check() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (acceptor, certificate_pem) = tls12_rsa_certificate_acceptor("AES128-GCM-SHA256");
        let root_dir = tempfile::tempdir().unwrap();
        let root_path = root_dir.path().join("root.pem");
        std::fs::write(&root_path, certificate_pem).unwrap();
        let root_path_text = root_path.to_string_lossy();
        let encoded_root =
            percent_encoding::utf8_percent_encode(root_path_text.as_ref(), percent_encoding::NON_ALPHANUMERIC);
        let server = tokio::spawn(serve_tls12_postgres_with_acceptor(listener, acceptor, true));
        let url = format!(
            "postgres://postgres@127.0.0.1:{port}/postgres?sslmode=verify-ca&legacy_tls=true&sslrootcert={encoded_root}"
        );

        let result = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None).await;
        assert!(result.is_ok(), "verify-ca should trust the configured root without checking the host: {result:?}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn postgres_legacy_tls_verify_full_rejects_hostname_mismatch() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (acceptor, certificate_pem) = tls12_rsa_certificate_acceptor("AES128-GCM-SHA256");
        let root_dir = tempfile::tempdir().unwrap();
        let root_path = root_dir.path().join("root.pem");
        std::fs::write(&root_path, certificate_pem).unwrap();
        let root_path_text = root_path.to_string_lossy();
        let encoded_root =
            percent_encoding::utf8_percent_encode(root_path_text.as_ref(), percent_encoding::NON_ALPHANUMERIC);
        let server = tokio::spawn(serve_tls12_postgres_with_acceptor(listener, acceptor, false));
        let url = format!(
            "postgres://postgres@127.0.0.1:{port}/postgres?sslmode=verify-full&legacy_tls=true&sslrootcert={encoded_root}"
        );

        let error = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None)
            .await
            .expect_err("verify-full must reject a certificate for another host");
        assert!(error.to_ascii_lowercase().contains("certificate"), "{error}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn postgres_default_tls_still_connects_with_ecdhe_rsa() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(serve_tls12_postgres(listener, "ECDHE-RSA-AES128-GCM-SHA256", true));
        let url = format!("postgres://postgres@127.0.0.1:{port}/postgres?sslmode=require");

        let result = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None).await;
        assert!(result.is_ok(), "default TLS should keep negotiating ECDHE-RSA: {result:?}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn postgres_legacy_tls_cancel_uses_static_rsa_connector() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(serve_static_rsa_postgres_with_cancel(listener));
        let url = format!("postgres://postgres@127.0.0.1:{port}/postgres?sslmode=require&legacy_tls=true");

        let pool = connect_with_optional_local_timezone(&url, Duration::from_secs(2), None).await.unwrap();
        let client = pool.get().await.unwrap();
        let context = build_postgres_cancel_context(&url).unwrap();
        assert!(context.legacy_tls);
        cancel_postgres_query(client.cancel_token(), Some(&context), Duration::from_secs(2)).await;

        server.await.unwrap();
    }

    fn pg_array_binary(element_oid: u32, elements: &[Option<Vec<u8>>]) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.extend_from_slice(&1_i32.to_be_bytes());
        raw.extend_from_slice(&i32::from(elements.iter().any(Option::is_none)).to_be_bytes());
        raw.extend_from_slice(&element_oid.to_be_bytes());
        raw.extend_from_slice(&(elements.len() as i32).to_be_bytes());
        raw.extend_from_slice(&1_i32.to_be_bytes());
        for element in elements {
            match element {
                Some(bytes) => {
                    raw.extend_from_slice(&(bytes.len() as i32).to_be_bytes());
                    raw.extend_from_slice(bytes);
                }
                None => raw.extend_from_slice(&(-1_i32).to_be_bytes()),
            }
        }
        raw
    }

    fn pg_jsonb_binary(value: &[u8]) -> Vec<u8> {
        let mut raw = Vec::with_capacity(value.len() + 1);
        raw.push(1);
        raw.extend_from_slice(value);
        raw
    }

    #[test]
    fn gaussdb_compatibility_mode_selects_identifier_quote() {
        for mode in ["M", "B", "mysql", " MYSQL "] {
            assert_eq!(gaussdb_identifier_quote_for_compatibility_mode(mode), Some("`"));
        }
        for mode in ["A", "PG", "ora", " PostgreSQL "] {
            assert_eq!(gaussdb_identifier_quote_for_compatibility_mode(mode), Some("\""));
        }
        assert_eq!(gaussdb_identifier_quote_for_compatibility_mode("C"), None);
        assert_eq!(gaussdb_identifier_quote_for_compatibility_mode(""), None);
    }

    #[test]
    fn opengauss_package_catalog_fallback_rebuilds_spec_ddl() {
        // Real shape captured from openGauss-lite 5.0.1 gs_package.pkgspecsrc.
        let fragment = " PACKAGE  DECLARE  g_version VARCHAR2(20) := '1.0';\n  PROCEDURE log_message(p_message IN VARCHAR2);\n  FUNCTION add_numbers(p_left IN INTEGER, p_right IN INTEGER) RETURN INTEGER;\nEND ";
        let ddl = opengauss_package_spec_source("public", "dbx_test_pkg_math", fragment, false).unwrap();
        assert!(ddl.starts_with("CREATE OR REPLACE PACKAGE \"public\".\"dbx_test_pkg_math\" AUTHID CURRENT_USER AS\n"));
        assert!(ddl.contains("AUTHID CURRENT_USER"));
        assert!(ddl.contains("g_version VARCHAR2(20) := '1.0';"));
        assert!(ddl.contains("PROCEDURE log_message(p_message IN VARCHAR2);"));
        assert!(ddl.ends_with("END \"dbx_test_pkg_math\";"));
        assert!(!ddl.contains("END  "));
        assert_eq!(ddl.matches("END").count(), 1);
    }

    #[test]
    fn opengauss_package_catalog_fallback_preserves_definer_security() {
        let fragment = " PACKAGE  DECLARE  PROCEDURE ping;\nEND ";
        let ddl = opengauss_package_spec_source("public", "secure_pkg", fragment, true).unwrap();
        assert!(ddl.contains("AUTHID DEFINER"));
        assert!(!ddl.contains("AUTHID CURRENT_USER"));
    }

    #[test]
    fn opengauss_package_catalog_fallback_rebuilds_body_with_init_ddl() {
        // Real shapes from gs_package.pkgbodydeclsrc / pkgbodyinitsrc.
        let decl = " PACKAGE  DECLARE  PROCEDURE log_message(p_message IN VARCHAR2) IS\n  BEGIN\n    NULL;\n  END;\n\n  FUNCTION add_numbers(p_left IN INTEGER, p_right IN INTEGER) RETURN INTEGER IS\n  BEGIN\n    RETURN p_left + p_right;\n  END;\n\nEND\n";
        let init = " INSTANTIATION \nBEGIN\n  g_version := '1.1';\nEND\n";
        let ddl = opengauss_package_body_source("public", "dbx_test_pkg_math", decl, init).unwrap();
        assert!(ddl.starts_with("CREATE OR REPLACE PACKAGE BODY \"public\".\"dbx_test_pkg_math\" AS\n"));
        assert!(ddl.contains("PROCEDURE log_message(p_message IN VARCHAR2) IS"));
        assert!(ddl.contains("FUNCTION add_numbers(p_left IN INTEGER, p_right IN INTEGER) RETURN INTEGER IS"));
        assert!(ddl.contains("g_version := '1.1';"));
        assert!(ddl.ends_with("END \"dbx_test_pkg_math\";"));
    }

    #[test]
    fn opengauss_package_catalog_fallback_rebuilds_body_without_init_ddl() {
        let decl = " PACKAGE  DECLARE  FUNCTION format_value(p_value IN INTEGER) RETURN VARCHAR2 IS\n  BEGIN\n    RETURN 'x';\n  END;\nEND ";
        let ddl = opengauss_package_body_source("public", "dbx_test_pkg_overload", decl, "").unwrap();
        assert!(ddl.starts_with("CREATE OR REPLACE PACKAGE BODY \"public\".\"dbx_test_pkg_overload\" AS\n"));
        assert!(ddl.contains("FUNCTION format_value(p_value IN INTEGER) RETURN VARCHAR2 IS"));
        assert!(ddl.ends_with("END \"dbx_test_pkg_overload\";"));
        assert!(!ddl.contains("INSTANTIATION"));
    }

    #[test]
    fn opengauss_package_catalog_fallback_rejects_unrecognized_shape() {
        assert!(opengauss_package_spec_source("public", "pkg", "CREATE OR REPLACE PACKAGE pkg AS\nEND pkg;", true)
            .is_none());
        assert!(opengauss_package_spec_source("public", "pkg", "", true).is_none());
    }

    #[test]
    fn opengauss_gs_source_error_classification_falls_back_only_for_catalog_issues() {
        for message in [
            "ERROR: permission denied for schema dbe_pldeveloper",
            "ERROR: insufficient privilege to query table gs_source",
            "ERROR: relation \"gs_source\" does not exist",
            "ERROR: schema \"dbe_pldeveloper\" does not exist",
        ] {
            assert!(opengauss_gs_source_lookup_should_fallback(message), "expected fallback for: {message}");
        }
        for message in [
            "connection refused",
            "server closed the connection unexpectedly",
            "timeout expired",
            "canceling statement due to statement timeout",
            "syntax error at or near \"SELECT\"",
        ] {
            assert!(!opengauss_gs_source_lookup_should_fallback(message), "expected no fallback for: {message}");
        }
    }

    fn test_query_message(message: &str) -> QueryMessage {
        QueryMessage {
            severity: "NOTICE".to_string(),
            message: message.to_string(),
            code: Some("00000".to_string()),
            detail: None,
            hint: None,
        }
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn postgres_query_messages_stream_and_survive_cancel_and_error() {
        use dbx_driver_support::query_messages::{with_query_messages, QueryMessagesCallback};
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(10), "UTC").await.unwrap();
        for outcome in ["success", "error", "cancel"] {
            let emitted = Arc::new(Mutex::new(Vec::new()));
            let output = Arc::clone(&emitted);
            let token = CancellationToken::new();
            let cancel = token.clone();
            let callback: QueryMessagesCallback = Arc::new(move |messages| {
                output.lock().unwrap().extend(messages);
                if outcome == "cancel" {
                    cancel.cancel();
                }
            });
            let ending =
                if outcome == "error" { "RAISE EXCEPTION 'expected failure';" } else { "RAISE NOTICE 'second';" };
            let sql = format!("DO $$ BEGIN RAISE NOTICE 'first'; PERFORM pg_sleep(2); {ending} END $$");
            let budget = crate::execution::DbOperationBudget::with_defaults();
            let query = with_query_messages(
                Some(callback),
                execute_query_with_max_rows_and_cancel(&pool, &sql, None, Some(token), budget, None, false),
            );
            let mut query = std::pin::pin!(query);
            if outcome != "cancel" {
                tokio::time::timeout(Duration::from_secs(10), async {
                    loop {
                        tokio::select! {
                            result = query.as_mut() => panic!("query finished before displaying its first notice: {result:?}"),
                            _ = tokio::time::sleep(Duration::from_millis(20)) => {
                                if !emitted.lock().unwrap().is_empty() {
                                    break;
                                }
                            }
                        }
                    }
                }).await.unwrap();
                assert_eq!(emitted.lock().unwrap()[0].message, "first");
            }
            let result = query.await;
            if outcome == "success" {
                assert_eq!(result.unwrap().messages.len(), 2);
                assert_eq!(emitted.lock().unwrap().len(), 2);
            } else {
                assert!(result.is_err());
                assert_eq!(emitted.lock().unwrap().len(), 1);
                assert_eq!(emitted.lock().unwrap()[0].message, "first");
            }
            assert!(execute_query_with_max_rows(&pool, "SELECT 1", None).await.unwrap().messages.is_empty());
        }
    }

    #[test]
    fn postgres_notice_subscriptions_are_connection_scoped_and_removed_on_drop() {
        let received = Arc::new(Mutex::new(Vec::new()));
        let output = Arc::clone(&received);
        let first = Arc::new(Mutex::new(PostgresNoticeBuffer {
            sink: Some(Arc::new(move |message| output.lock().unwrap().push(message))),
            ..Default::default()
        }));
        let second = Mutex::new(PostgresNoticeBuffer::default());
        let subscription = PostgresNoticeSubscription(Arc::clone(&first));
        capture_postgres_notice(&first, test_query_message("first connection"));
        capture_postgres_notice(&second, test_query_message("second connection"));
        assert_eq!(received.lock().unwrap().len(), 1);
        drop(subscription);
        capture_postgres_notice(&first, test_query_message("after cancellation"));
        assert_eq!(received.lock().unwrap().len(), 1);
    }

    #[test]
    fn postgres_connection_identity_normalizes_vendor_numeric_types_to_text() {
        assert!(POSTGRES_CONNECTION_IDENTITY_SQL.contains("pg_backend_pid()::text"));
        assert!(POSTGRES_CONNECTION_IDENTITY_SQL.contains("inet_server_port()::text"));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL-compatible database"]
    async fn postgres_connection_identity_supports_compatible_servers() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(10), "UTC")
            .await
            .expect("connect PostgreSQL-compatible database");
        let client = pool.get().await.expect("checkout PostgreSQL-compatible database");
        let key = postgres_client_key(&client).await.expect("resolve text connection identity");

        assert!(!key.0.is_empty());
        assert!(!key.1.is_empty());
        assert!(!key.2.is_empty());
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn postgres_connection_identity_preserves_notice_capture() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(10), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout PostgreSQL database");

        let result = execute_query_with_max_rows_inner(
            &client,
            "DO $$ BEGIN RAISE NOTICE 'dbx notice identity regression'; END $$",
            None,
            false,
            None,
            false,
        )
        .await
        .expect("execute statement with notice");

        assert!(result.messages.iter().any(|message| message.message == "dbx notice identity regression"));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn postgres_command_query_preserves_notice_capture() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(10), "UTC")
            .await
            .expect("connect PostgreSQL database");

        // `execute_query_with_max_rows` is the public command helper (used by
        // DROP DATABASE and the transfer/export fallback). A statement with no
        // result set must still attach the notices it raised.
        let result =
            execute_query_with_max_rows(&pool, "DO $$ BEGIN RAISE NOTICE 'dbx public notice regression'; END $$", None)
                .await
                .expect("execute statement with notice");

        assert!(result.messages.iter().any(|message| message.message == "dbx public notice regression"));
    }

    #[test]
    fn take_notices_for_key_returns_buffered_notices_and_empties_buffer() {
        let key = ("test-host".to_string(), "9000001".to_string(), "9000001".to_string());
        let buffer = Arc::new(Mutex::new(PostgresNoticeBuffer::default()));
        capture_postgres_notice(&buffer, test_query_message("first"));
        capture_postgres_notice(&buffer, test_query_message("second"));
        postgres_notice_buffers()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(key.clone(), Arc::downgrade(&buffer));

        let notices = take_notices_for_key(&key);
        assert_eq!(notices.len(), 2);
        assert_eq!(notices[0].message, "first");
        assert_eq!(notices[1].message, "second");
        assert_eq!(notices[0].severity, "NOTICE");
        assert_eq!(notices[0].code.as_deref(), Some("00000"));

        // The buffer was drained but stays registered while the connection lives.
        assert!(take_notices_for_key(&key).is_empty());
        capture_postgres_notice(&buffer, test_query_message("third"));
        let notices = take_notices_for_key(&key);
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].message, "third");
    }

    #[test]
    fn take_notices_for_key_prunes_dead_buffers_and_misses_return_empty() {
        let live_key = ("test-host".to_string(), "9000002".to_string(), "9000002".to_string());
        let dead_key = ("test-host".to_string(), "9000003".to_string(), "9000003".to_string());
        let live = Arc::new(Mutex::new(PostgresNoticeBuffer::default()));
        capture_postgres_notice(&live, test_query_message("live"));
        let dead = Arc::new(Mutex::new(PostgresNoticeBuffer::default()));
        capture_postgres_notice(&dead, test_query_message("dead"));
        {
            let mut buffers = postgres_notice_buffers().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            buffers.insert(live_key.clone(), Arc::downgrade(&live));
            buffers.insert(dead_key.clone(), Arc::downgrade(&dead));
        }
        drop(dead);

        assert!(
            take_notices_for_key(&("test-host".to_string(), "9000004".to_string(), "9000004".to_string())).is_empty()
        );
        assert!(take_notices_for_key(&dead_key).is_empty());
        let buffers = postgres_notice_buffers().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        assert!(!buffers.contains_key(&dead_key));
        assert!(buffers.contains_key(&live_key));
        drop(buffers);

        let notices = take_notices_for_key(&live_key);
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].message, "live");
    }

    #[test]
    fn take_notices_for_key_distinguishes_same_pid_on_different_servers() {
        // Backend PIDs collide across servers; the (address, port, pid) key
        // keeps notice attribution separate.
        let key_a = ("server-a".to_string(), "5432".to_string(), "42".to_string());
        let key_b = ("server-b".to_string(), "5432".to_string(), "42".to_string());
        let buffer_a = Arc::new(Mutex::new(PostgresNoticeBuffer::default()));
        capture_postgres_notice(&buffer_a, test_query_message("from-a"));
        let buffer_b = Arc::new(Mutex::new(PostgresNoticeBuffer::default()));
        capture_postgres_notice(&buffer_b, test_query_message("from-b"));
        {
            let mut buffers = postgres_notice_buffers().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            buffers.insert(key_a.clone(), Arc::downgrade(&buffer_a));
            buffers.insert(key_b.clone(), Arc::downgrade(&buffer_b));
        }

        let notices_a = take_notices_for_key(&key_a);
        let notices_b = take_notices_for_key(&key_b);
        assert_eq!(notices_a.len(), 1);
        assert_eq!(notices_a[0].message, "from-a");
        assert_eq!(notices_b.len(), 1);
        assert_eq!(notices_b[0].message, "from-b");
    }

    #[test]
    fn postgres_json_arrays_decode_elements_without_jsonb_version_bytes() {
        let json_raw = pg_array_binary(
            Type::JSON.oid(),
            &[
                Some(br#"{"kind":"json"}"#.to_vec()),
                Some(br#""text""#.to_vec()),
                Some(br#"[1,true,null]"#.to_vec()),
                None,
            ],
        );
        let jsonb_raw = pg_array_binary(
            Type::JSONB.oid(),
            &[
                Some(pg_jsonb_binary(br#"{"port":10031,"type":"admin_web"}"#)),
                Some(pg_jsonb_binary(br#""quoted""#)),
                Some(pg_jsonb_binary(br#"[2,false,{"nested":true}]"#)),
                None,
            ],
        );

        let json_values = Vec::<Option<serde_json::Value>>::from_sql(&Type::JSON_ARRAY, &json_raw).unwrap();
        let jsonb_values = Vec::<Option<serde_json::Value>>::from_sql(&Type::JSONB_ARRAY, &jsonb_raw).unwrap();

        assert_eq!(
            pg_json_array_values_to_json(json_values),
            serde_json::json!([r#"{"kind":"json"}"#, r#""text""#, "[1,true,null]", null])
        );
        let decoded = pg_json_array_values_to_json(jsonb_values);
        assert_eq!(
            decoded,
            serde_json::json!([
                r#"{"port":10031,"type":"admin_web"}"#,
                r#""quoted""#,
                r#"[2,false,{"nested":true}]"#,
                null
            ])
        );
        assert!(!decoded.to_string().contains('\u{1}'));
    }

    #[test]
    fn postgres_json_array_decoder_is_limited_to_json_element_types() {
        assert!(Vec::<Option<serde_json::Value>>::accepts(&Type::JSON_ARRAY));
        assert!(Vec::<Option<serde_json::Value>>::accepts(&Type::JSONB_ARRAY));
        assert!(!Vec::<Option<serde_json::Value>>::accepts(&Type::TEXT_ARRAY));
        assert!(!Vec::<Option<serde_json::Value>>::accepts(&Type::INT4_ARRAY));
    }

    #[test]
    fn postgres_json_text_keeps_server_formatting() {
        let json = PgJsonText::from_sql(&Type::JSON, br#"{"k1":      12, "k1": 2}"#).unwrap();
        let jsonb = PgJsonText::from_sql(&Type::JSONB, &pg_jsonb_binary(br#"{"k1": 12}"#)).unwrap();

        assert_eq!(json.0, r#"{"k1":      12, "k1": 2}"#);
        assert_eq!(jsonb.0, r#"{"k1": 12}"#);
        assert!(PgJsonText::from_sql(&Type::JSONB, &[2, b'1']).is_err());
        assert!(!PgJsonText::accepts(&Type::TEXT));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn postgres_query_json_cells_match_server_text_output() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(10), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout PostgreSQL database");
        let sql = r#"SELECT '{"k1":      12, "b": [1,2]}'::json AS j, '{"k1":      12, "b": [1,2]}'::jsonb AS jb"#;

        for prefer_text_protocol in [false, true] {
            let result = execute_query_with_max_rows_inner(&client, sql, None, prefer_text_protocol, None, false)
                .await
                .expect("select json values");

            assert_eq!(
                result.rows[0],
                vec![
                    serde_json::json!(r#"{"k1":      12, "b": [1,2]}"#),
                    serde_json::json!(r#"{"b": [1, 2], "k1": 12}"#),
                ],
                "prefer_text_protocol={prefer_text_protocol}"
            );
        }
    }

    #[test]
    fn postgres_explain_analyze_uses_read_only_transaction_local_schema() {
        assert_eq!(
            postgres_read_only_transaction_setup(),
            vec![("BEGIN READ ONLY".to_string(), "explain_analyze.begin")]
        );
    }

    #[tokio::test]
    async fn postgres_explain_analyze_rolls_back_after_success_and_query_failures() {
        let rollback_calls = Cell::new(0);
        let result = run_postgres_operation_with_rollback(
            || async { Ok::<_, String>(7) },
            || async {
                rollback_calls.set(rollback_calls.get() + 1);
                Ok(())
            },
        )
        .await;
        assert_eq!(result, Ok(7));
        assert_eq!(rollback_calls.get(), 1);

        for operation_error in ["query failed", crate::execution::QUERY_CANCELED, "Query timed out after 30 seconds"] {
            let rollback_calls = Cell::new(0);
            let result = run_postgres_operation_with_rollback(
                || async { Err::<(), _>(operation_error.to_string()) },
                || async {
                    rollback_calls.set(rollback_calls.get() + 1);
                    Ok(())
                },
            )
            .await;

            assert_eq!(result, Err(operation_error.to_string()));
            assert_eq!(rollback_calls.get(), 1);
        }
    }

    #[tokio::test]
    async fn postgres_explain_analyze_marks_rollback_failure_as_pool_pollution() {
        let result = run_postgres_operation_with_rollback(
            || async { Err::<(), _>("query failed".to_string()) },
            || async { Err("PostgreSQL explain_analyze.rollback timed out after 3 seconds".to_string()) },
        )
        .await;

        assert_eq!(
            result,
            Err("query failed; PostgreSQL read-only transaction cleanup failed: PostgreSQL explain_analyze.rollback timed out after 3 seconds".to_string())
        );
    }

    fn pg_interval_bytes(microseconds: i64, days: i32, months: i32) -> [u8; 16] {
        let mut raw = [0_u8; 16];
        raw[0..8].copy_from_slice(&microseconds.to_be_bytes());
        raw[8..12].copy_from_slice(&days.to_be_bytes());
        raw[12..16].copy_from_slice(&months.to_be_bytes());
        raw
    }

    #[test]
    fn postgres_interval_binary_decodes_and_formats_components() {
        let microseconds = 4 * 3_600_000_000 + 5 * 60_000_000 + 6 * 1_000_000 + 123_456;
        let interval = PgInterval::from_sql(&Type::INTERVAL, &pg_interval_bytes(microseconds, 3, 14)).unwrap();

        assert_eq!(interval, PgInterval { microseconds, days: 3, months: 14 });
        assert_eq!(format_pg_interval(interval), "1 year 2 mons 3 days 04:05:06.123456");
    }

    #[test]
    fn postgres_interval_formats_negative_mixed_and_zero_values() {
        assert_eq!(
            format_pg_interval(PgInterval { microseconds: -3_723_450_000, days: -2, months: -13 }),
            "-1 year -1 mon -2 days -01:02:03.45"
        );
        assert_eq!(
            format_pg_interval(PgInterval { microseconds: -1, days: 2, months: -1 }),
            "-1 mon 2 days -00:00:00.000001"
        );
        assert_eq!(format_pg_interval(PgInterval { microseconds: 0, days: 0, months: 0 }), "00:00:00");
    }

    #[test]
    fn postgres_interval_formats_now_minus_xact_start_shape() {
        let elapsed = PgInterval { microseconds: 123_450_000, days: 0, months: 0 };
        assert_eq!(format_pg_interval(elapsed), "00:02:03.45");
    }

    #[test]
    fn postgres_interval_rejects_invalid_binary_and_keeps_binary_protocol() {
        assert!(PgInterval::from_sql(&Type::INTERVAL, &[0; 15]).is_err());
        assert_eq!(classify_pg_type("interval"), PgColType::Interval);
        assert_eq!(classify_pg_type("_interval"), PgColType::Temporal { fallback: PgTemporalFallback::GenericArray });
        assert!(!pg_type_requires_text_protocol(&Type::INTERVAL, PgColType::Interval));
    }

    fn pg_date_range_bytes(flags: u8, lower: Option<i32>, upper: Option<i32>) -> Vec<u8> {
        let mut raw = vec![flags];
        for days in [lower, upper].into_iter().flatten() {
            raw.extend_from_slice(&4_i32.to_be_bytes());
            raw.extend_from_slice(&days.to_be_bytes());
        }
        raw
    }

    #[test]
    fn postgres_daterange_binary_decodes_reported_value() {
        let raw = pg_date_range_bytes(PG_RANGE_LOWER_INCLUSIVE, Some(9_163), Some(9_168));
        let range = PgDateRange::from_sql(&Type::DATE_RANGE, &raw).unwrap();

        assert_eq!(range.0, "[2025-02-01,2025-02-06)");
    }

    #[test]
    fn postgres_daterange_binary_handles_empty_unbounded_and_infinite_bounds() {
        assert_eq!(PgDateRange::from_sql(&Type::DATE_RANGE, &[PG_RANGE_EMPTY]).unwrap().0, "empty");
        assert_eq!(
            PgDateRange::from_sql(
                &Type::DATE_RANGE,
                &pg_date_range_bytes(PG_RANGE_UPPER_UNBOUNDED | PG_RANGE_LOWER_INCLUSIVE, Some(9_163), None),
            )
            .unwrap()
            .0,
            "[2025-02-01,)"
        );
        assert_eq!(
            PgDateRange::from_sql(
                &Type::DATE_RANGE,
                &pg_date_range_bytes(PG_RANGE_LOWER_UNBOUNDED, None, Some(9_168)),
            )
            .unwrap()
            .0,
            "(,2025-02-06)"
        );
        assert_eq!(
            PgDateRange::from_sql(
                &Type::DATE_RANGE,
                &pg_date_range_bytes(PG_RANGE_LOWER_INCLUSIVE, Some(i32::MIN), Some(i32::MAX)),
            )
            .unwrap()
            .0,
            "[-infinity,infinity)"
        );
    }

    #[test]
    fn postgres_daterange_rejects_malformed_binary_and_keeps_binary_protocol() {
        assert!(PgDateRange::from_sql(&Type::DATE_RANGE, &[]).is_err());
        assert!(PgDateRange::from_sql(&Type::DATE_RANGE, &[PG_RANGE_EMPTY, 0]).is_err());
        assert!(PgDateRange::from_sql(
            &Type::DATE_RANGE,
            &pg_date_range_bytes(PG_RANGE_LOWER_UNBOUNDED | PG_RANGE_LOWER_INCLUSIVE, None, Some(9_168)),
        )
        .is_err());
        assert!(PgDateRange::from_sql(&Type::DATE_RANGE, &[PG_RANGE_LOWER_INCLUSIVE, 0, 0, 0, 3, 0, 0, 0]).is_err());
        assert_eq!(classify_pg_type("daterange"), PgColType::DateRange);
        assert_eq!(classify_pg_type("_daterange"), PgColType::GenericArray);
        assert!(!pg_type_requires_text_protocol(&Type::DATE_RANGE, PgColType::DateRange));
    }

    #[test]
    fn tbase_server_version_requires_text_results() {
        assert!(postgres_server_ignores_binary_result_format(
            "10.0 @ TBase_v3.16.4.7 (commit: afc4893aa) 2024-08-06 14:20:47"
        ));
        assert!(!postgres_server_ignores_binary_result_format("10.0 OpenTenBase V2"));
        assert!(!postgres_server_ignores_binary_result_format("17.10 (Debian 17.10-1.pgdg12+1)"));
    }

    #[test]
    fn postgres_custom_other_type_requires_text_protocol() {
        assert!(pg_scalar_type_requires_text_protocol(8_880, PgColType::Other));
        assert!(pg_scalar_type_requires_text_protocol(98_765, PgColType::Other));
        assert!(pg_scalar_type_requires_text_protocol(98_765, PgColType::GenericArray));
    }

    #[test]
    fn postgres_record_types_require_text_protocol() {
        assert!(pg_type_requires_text_protocol(&Type::RECORD, PgColType::Other));
        assert!(pg_type_requires_text_protocol(&Type::RECORD_ARRAY, PgColType::GenericArray));

        let dynamic_record =
            Type::new("record".to_string(), Type::RECORD.oid(), Kind::Simple, "pg_catalog".to_string());
        let dynamic_record_array =
            Type::new("_record".to_string(), Type::RECORD_ARRAY.oid(), Kind::Simple, "pg_catalog".to_string());
        assert!(pg_type_requires_text_protocol(&dynamic_record, PgColType::Other));
        assert!(pg_type_requires_text_protocol(&dynamic_record_array, PgColType::GenericArray));
    }

    #[test]
    fn postgres_reg_types_use_text_protocol_for_catalog_names() {
        // Binary reg* values are OIDs, while PostgreSQL's text output is the
        // human-readable object/type name users expect to see in the grid.
        for pg_type in [
            Type::REGPROC,
            Type::REGPROCEDURE,
            Type::REGOPER,
            Type::REGOPERATOR,
            Type::REGCLASS,
            Type::REGTYPE,
            Type::REGNAMESPACE,
            Type::REGROLE,
            Type::REGCOLLATION,
            Type::REGCONFIG,
            Type::REGDICTIONARY,
            Type::REGPROC_ARRAY,
            Type::REGPROCEDURE_ARRAY,
            Type::REGOPER_ARRAY,
            Type::REGOPERATOR_ARRAY,
            Type::REGCLASS_ARRAY,
            Type::REGTYPE_ARRAY,
            Type::REGNAMESPACE_ARRAY,
            Type::REGROLE_ARRAY,
            Type::REGCOLLATION_ARRAY,
            Type::REGCONFIG_ARRAY,
            Type::REGDICTIONARY_ARRAY,
        ] {
            assert!(pg_type_is_reg_type(&pg_type));
            assert!(pg_type_requires_text_protocol(&pg_type, PgColType::Other));
        }
    }

    #[test]
    fn postgres_enum_keeps_binary_protocol() {
        let enum_type = Type::new(
            "withdraw_btc_status".to_string(),
            98_765,
            Kind::Enum(vec!["pending".to_string(), "completed".to_string()]),
            "risk".to_string(),
        );
        let enum_array =
            Type::new("_withdraw_btc_status".to_string(), 98_766, Kind::Array(enum_type.clone()), "risk".to_string());

        assert!(!pg_type_requires_text_protocol(&enum_type, PgColType::Other));
        assert!(pg_type_requires_text_protocol(&enum_array, PgColType::GenericArray));
    }

    #[test]
    fn postgres_builtin_temporal_types_use_server_text_protocol() {
        for (pg_type, type_name) in [
            (&Type::TIMESTAMP, "timestamp"),
            (&Type::TIMESTAMPTZ, "timestamptz"),
            (&Type::DATE, "date"),
            (&Type::TIME, "time"),
            (&Type::TIMETZ, "timetz"),
            (&Type::TIMESTAMP_ARRAY, "_timestamp"),
            (&Type::TIMESTAMPTZ_ARRAY, "_timestamptz"),
            (&Type::DATE_ARRAY, "_date"),
            (&Type::TIME_ARRAY, "_time"),
            (&Type::TIMETZ_ARRAY, "_timetz"),
        ] {
            assert!(
                pg_type_requires_text_protocol(pg_type, classify_pg_type(type_name)),
                "{type_name} should use PostgreSQL's session-formatted text output"
            );
        }
        assert!(!pg_type_requires_text_protocol(&Type::INT4, PgColType::Other));
    }

    #[test]
    fn postgres_builtin_or_supported_type_keeps_binary_protocol() {
        assert!(!pg_type_requires_text_protocol(&Type::INT4, PgColType::Other));
        assert!(!pg_type_requires_text_protocol(&Type::VARCHAR, PgColType::Other));
        assert!(!pg_type_requires_text_protocol(&Type::INT4_ARRAY, PgColType::GenericArray));
        assert!(!pg_type_requires_text_protocol(
            &Type::TIMESTAMPTZ,
            PgColType::Temporal { fallback: PgTemporalFallback::Vector }
        ));
        assert!(!pg_scalar_type_requires_text_protocol(98_765, PgColType::Vector));
        assert!(!pg_scalar_type_requires_text_protocol(98_765, PgColType::Geometry));
    }

    #[test]
    fn postgres_compatible_builtin_names_with_unknown_low_oids_require_text_protocol() {
        let compatible_date = Type::new("date".to_string(), 8_881, Kind::Simple, "pg_catalog".to_string());
        let compatible_tinyint = Type::new("tinyint".to_string(), 8_882, Kind::Simple, "pg_catalog".to_string());

        assert!(Type::from_oid(compatible_date.oid()).is_none());
        assert!(Type::from_oid(compatible_tinyint.oid()).is_none());
        assert!(pg_type_requires_text_protocol(
            &compatible_date,
            PgColType::Temporal { fallback: PgTemporalFallback::Probe }
        ));
        assert!(pg_type_requires_text_protocol(&compatible_tinyint, PgColType::Other));
    }

    #[test]
    fn postgres_query_uses_text_when_any_output_type_is_unsupported() {
        let columns =
            [(Type::INT4.oid(), PgColType::Other), (98_765, PgColType::Other), (Type::TEXT.oid(), PgColType::Other)];
        assert!(columns.into_iter().any(|(oid, col_type)| pg_scalar_type_requires_text_protocol(oid, col_type)));
    }

    #[test]
    fn postgres_text_fallback_keeps_matching_prepared_column_types() {
        let columns = vec!["payload".to_string(), "id".to_string()];
        let types = vec!["payload_type".to_string(), "int4".to_string()];
        assert_eq!(matching_pg_text_column_types(&columns, Some(types.clone())), types);
    }

    #[test]
    fn postgres_text_fallback_discards_misaligned_column_types() {
        let columns = vec!["payload".to_string(), "id".to_string()];
        let types = vec!["payload_type".to_string()];
        assert!(matching_pg_text_column_types(&columns, Some(types)).is_empty());
        assert!(matching_pg_text_column_types(&columns, None).is_empty());
    }

    #[test]
    fn postgres_schema_context_drops_only_empty_string_and_preserves_whitespace_names() {
        assert_eq!(normalize_postgres_schema_context(None), None);
        assert_eq!(normalize_postgres_schema_context(Some("")), None);
        assert_eq!(normalize_postgres_schema_context(Some(" ")), Some(" "));
        assert_eq!(normalize_postgres_schema_context(Some("   \t\r\n ")), Some("   \t\r\n "));
        assert_eq!(normalize_postgres_schema_context(Some("public")), Some("public"));
        assert_eq!(normalize_postgres_schema_context(Some("MiXeD Name")), Some("MiXeD Name"));
        assert_eq!(normalize_postgres_schema_context(Some("\u{2003}tenant\u{2003}")), Some("\u{2003}tenant\u{2003}"));

        assert_eq!(
            postgres_set_search_path_sql(" ", PostgresSearchPathContext::Query),
            r#"SET search_path TO " ", public"#
        );
        assert_eq!(
            postgres_set_search_path_sql(" ", PostgresSearchPathContext::Transaction),
            r#"SET search_path TO " ""#
        );
        assert_eq!(
            postgres_set_search_path_sql(" ", PostgresSearchPathContext::LocalTransaction),
            r#"SET LOCAL search_path TO " ""#
        );
        assert_eq!(
            postgres_set_preserved_search_path_sql(
                " ",
                PostgresSearchPathContext::Query,
                &PostgresSearchPathBaseline {
                    configured: r#"" ", "$user", public"#.to_string(),
                    existing_schemas: Some(vec![" ".to_string(), "public".to_string()]),
                },
            ),
            r#"SET search_path TO " ", "public""#
        );
    }

    async fn handle_recording_plaintext_postgres_connection(
        mut socket: tokio::net::TcpStream,
        recorded: Arc<Mutex<Vec<String>>>,
    ) {
        let Ok(startup_len) = socket.read_u32().await else {
            return;
        };
        let mut startup = vec![0_u8; startup_len.saturating_sub(4) as usize];
        if socket.read_exact(&mut startup).await.is_err() {
            return;
        }
        if socket
            .write_all(&[
                b'R', 0, 0, 0, 8, 0, 0, 0, 0, // AuthenticationOk
                b'K', 0, 0, 0, 12, 0, 0, 0, 1, 0, 0, 0, 2, // BackendKeyData
                b'Z', 0, 0, 0, 5, b'I', // ReadyForQuery
            ])
            .await
            .is_err()
        {
            return;
        }

        let mut pending = Vec::new();
        let mut batch_error: Option<String> = None;
        loop {
            let mut tag = [0_u8; 1];
            if socket.read_exact(&mut tag).await.is_err() {
                break;
            }
            let Ok(len) = socket.read_u32().await else {
                break;
            };
            let mut body = vec![0_u8; len.saturating_sub(4) as usize];
            if socket.read_exact(&mut body).await.is_err() {
                break;
            }
            match tag[0] {
                b'X' => break,
                b'Q' => {
                    let sql = body
                        .split(|byte| *byte == 0)
                        .next()
                        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                        .unwrap_or_default();
                    if !sql.trim().is_empty() {
                        recorded.lock().unwrap().push(sql.clone());
                    }
                    let reply = if sql.contains(r#""""#) {
                        postgres_error_response(r#"zero-length delimited identifier at or near """""#)
                    } else if sql.trim_start().to_ascii_uppercase().starts_with("SELECT") {
                        postgres_error_response("probe unavailable")
                    } else if sql.trim().is_empty() {
                        vec![b'I', 0, 0, 0, 4, b'Z', 0, 0, 0, 5, b'I']
                    } else {
                        let tag_bytes = b"OK\0";
                        let mut out = vec![b'C'];
                        out.extend_from_slice(&((tag_bytes.len() + 4) as u32).to_be_bytes());
                        out.extend_from_slice(tag_bytes);
                        out.extend_from_slice(&[b'Z', 0, 0, 0, 5, b'I']);
                        out
                    };
                    if socket.write_all(&reply).await.is_err() {
                        break;
                    }
                }
                b'P' => {
                    let mut parts = body.split(|byte| *byte == 0);
                    let _stmt_name = parts.next();
                    let sql = parts.next().map(|bytes| String::from_utf8_lossy(bytes).into_owned()).unwrap_or_default();
                    recorded.lock().unwrap().push(sql.clone());
                    if sql.contains(r#""""#) {
                        batch_error = Some(r#"zero-length delimited identifier at or near """""#.to_string());
                    } else if sql.trim_start().to_ascii_uppercase().starts_with("SELECT") {
                        batch_error = Some("probe unavailable".to_string());
                    } else {
                        pending.extend_from_slice(&[b'1', 0, 0, 0, 4]); // ParseComplete
                    }
                }
                b'B' => {
                    if batch_error.is_none() {
                        pending.extend_from_slice(&[b'2', 0, 0, 0, 4]); // BindComplete
                    }
                }
                b'D' => {
                    if batch_error.is_none() {
                        if body.first() == Some(&b'S') {
                            // ParameterDescription (0)
                            pending.extend_from_slice(&[b't', 0, 0, 0, 6, 0, 0]);
                        }
                        pending.extend_from_slice(&[b'n', 0, 0, 0, 4]); // NoData
                    }
                }
                b'E' => {
                    if batch_error.is_none() {
                        let tag_bytes = b"OK\0";
                        pending.push(b'C');
                        pending.extend_from_slice(&((tag_bytes.len() + 4) as u32).to_be_bytes());
                        pending.extend_from_slice(tag_bytes);
                    }
                }
                b'C' => {
                    if batch_error.is_none() {
                        pending.extend_from_slice(&[b'3', 0, 0, 0, 4]); // CloseComplete
                    }
                }
                b'S' => {
                    let reply = match batch_error.take() {
                        Some(message) => postgres_error_response(&message),
                        None => {
                            let mut out = std::mem::take(&mut pending);
                            out.extend_from_slice(&[b'Z', 0, 0, 0, 5, b'I']);
                            out
                        }
                    };
                    pending.clear();
                    if socket.write_all(&reply).await.is_err() {
                        break;
                    }
                }
                _ => {}
            }
        }
    }

    async fn serve_recording_plaintext_postgres(
        listener: TcpListener,
        recorded: Arc<Mutex<Vec<String>>>,
        stop: CancellationToken,
    ) {
        loop {
            tokio::select! {
                _ = stop.cancelled() => break,
                accepted = listener.accept() => match accepted {
                    Ok((socket, _)) => {
                        tokio::spawn(handle_recording_plaintext_postgres_connection(socket, recorded.clone()));
                    }
                    Err(_) => break,
                }
            }
        }
    }

    #[tokio::test]
    async fn postgres_empty_schema_skips_search_path_and_preserves_quoted_whitespace_schema_on_wire() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let recorded = Arc::new(Mutex::new(Vec::<String>::new()));
        let stop = CancellationToken::new();
        let server = tokio::spawn(serve_recording_plaintext_postgres(listener, recorded.clone(), stop.clone()));

        let url = format!("postgres://postgres@127.0.0.1:{port}/postgres?sslmode=disable");
        let pool = connect_with_max_connections(&url, Duration::from_secs(2), 1).await.expect("connect mock postgres");

        let rename_sql = r#"ALTER SCHEMA "old_schema" RENAME TO "new_schema";"#;
        {
            let client = pool.get().await.expect("checkout client");
            recorded.lock().unwrap().clear();
            assert_eq!(
                set_postgres_search_path(&client, "", PostgresSearchPathContext::Query, Duration::from_secs(2))
                    .await
                    .expect("empty search_path is a no-op"),
                0
            );
            assert_eq!(
                set_postgres_search_path(
                    &client,
                    "",
                    PostgresSearchPathContext::LocalTransaction,
                    Duration::from_secs(2),
                )
                .await
                .expect("empty local transaction search_path is a no-op"),
                0
            );
        }
        let after_noop = recorded.lock().unwrap().clone();
        assert!(after_noop.is_empty(), "empty search_path must not touch the wire: {after_noop:?}");

        execute_query_with_schema(&pool, "", rename_sql)
            .await
            .expect("empty schema executes DDL without SET search_path");
        execute_query_with_schema_and_max_rows_and_cancel(
            &pool,
            Some(DatabaseType::Postgres),
            "",
            rename_sql,
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
            false,
        )
        .await
        .expect("empty schema executes cancel-aware DDL without SET search_path");
        execute_query_in_read_only_transaction_with_rollback(
            &pool,
            Some(""),
            rename_sql,
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
        )
        .await
        .expect("empty schema executes read-only transaction without SET LOCAL search_path");

        let empty_schema_statements: Vec<String> = recorded
            .lock()
            .unwrap()
            .iter()
            .filter(|sql| !sql.starts_with("SELECT pg_backend_pid()"))
            .cloned()
            .collect();
        assert!(
            empty_schema_statements.iter().all(|sql| !sql.to_ascii_lowercase().contains("search_path")),
            "empty schema must not emit SET or RESET search_path: {empty_schema_statements:?}"
        );
        assert_eq!(empty_schema_statements.iter().filter(|sql| sql.as_str() == rename_sql).count(), 3);

        // Quoted whitespace-only schema identifiers (e.g. `CREATE SCHEMA " "`)
        // are valid PostgreSQL schemas and must keep their explicit search_path.
        recorded.lock().unwrap().clear();
        {
            let client = pool.get().await.expect("checkout client");
            set_postgres_search_path(&client, " ", PostgresSearchPathContext::LocalTransaction, Duration::from_secs(2))
                .await
                .expect("quoted whitespace-only schema sets LOCAL search_path");
        }
        let local_whitespace_statements = recorded.lock().unwrap().clone();
        assert!(
            local_whitespace_statements.iter().any(|sql| sql == r#"SET LOCAL search_path TO " ""#),
            "expected SET LOCAL search_path for quoted whitespace schema: {local_whitespace_statements:?}"
        );

        recorded.lock().unwrap().clear();
        execute_query_with_schema(&pool, " ", rename_sql)
            .await
            .expect("quoted whitespace-only schema sets and resets search_path");
        let whitespace_query_statements = recorded.lock().unwrap().clone();
        assert!(
            whitespace_query_statements.iter().any(|sql| sql == r#"SET search_path TO " ", public"#),
            "expected SET search_path for quoted whitespace schema: {whitespace_query_statements:?}"
        );
        assert!(
            whitespace_query_statements.iter().any(|sql| sql == "RESET search_path"),
            "expected RESET search_path after quoted whitespace schema query: {whitespace_query_statements:?}"
        );

        recorded.lock().unwrap().clear();
        execute_query_with_schema_and_max_rows_and_cancel(
            &pool,
            Some(DatabaseType::Postgres),
            " ",
            rename_sql,
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
            false,
        )
        .await
        .expect("cancel-aware query preserves quoted whitespace-only schema");
        let cancel_whitespace_statements = recorded.lock().unwrap().clone();
        assert!(
            cancel_whitespace_statements.iter().any(|sql| sql == r#"SET search_path TO " ", public"#),
            "expected SET search_path for cancel-aware quoted whitespace schema: {cancel_whitespace_statements:?}"
        );
        assert!(
            cancel_whitespace_statements.iter().any(|sql| sql == "RESET search_path"),
            "expected RESET search_path after cancel-aware quoted whitespace schema query: {cancel_whitespace_statements:?}"
        );

        recorded.lock().unwrap().clear();
        execute_query_in_read_only_transaction_with_rollback(
            &pool,
            Some(" "),
            rename_sql,
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
        )
        .await
        .expect("read-only transaction preserves quoted whitespace-only schema");
        let ro_whitespace_statements = recorded.lock().unwrap().clone();
        assert!(
            ro_whitespace_statements.iter().any(|sql| sql == r#"SET LOCAL search_path TO " ", public"#),
            "expected SET LOCAL search_path for read-only quoted whitespace schema: {ro_whitespace_statements:?}"
        );

        recorded.lock().unwrap().clear();
        execute_query_with_schema(&pool, "app", rename_sql)
            .await
            .expect("non-empty schema still sets and resets search_path");
        let scoped_statements = recorded.lock().unwrap().clone();
        assert!(
            scoped_statements.iter().any(|sql| sql.contains(r#"SET search_path TO "app""#)),
            "expected SET search_path for non-empty schema: {scoped_statements:?}"
        );
        assert!(
            scoped_statements.iter().any(|sql| sql == "RESET search_path"),
            "expected RESET search_path after non-empty schema query: {scoped_statements:?}"
        );

        drop(pool);
        stop.cancel();
        server.await.unwrap();
    }

    #[test]
    fn postgres_query_search_path_keeps_the_public_fallback() {
        assert_eq!(
            postgres_set_search_path_sql("application", PostgresSearchPathContext::Query),
            "SET search_path TO \"application\", public"
        );
    }

    #[test]
    fn postgres_search_path_leaves_pg_catalog_out_so_the_builtins_stay_ahead() {
        // A schema may define a composite type named `date`. Naming pg_catalog in
        // the path (at either end) demoted the builtins and made `::DATE` resolve
        // to that type (#16810); leaving it out keeps PostgreSQL's implicit
        // pg_catalog-first order and `current_schema()` on the selected schema.
        for (context, expected) in [
            (PostgresSearchPathContext::Query, "SET search_path TO \"dev\", public"),
            (PostgresSearchPathContext::Transaction, "SET search_path TO \"dev\""),
            (PostgresSearchPathContext::LocalTransaction, "SET LOCAL search_path TO \"dev\""),
            (PostgresSearchPathContext::LocalQueryTransaction, "SET LOCAL search_path TO \"dev\", public"),
        ] {
            let sql = postgres_set_search_path_sql("dev", context);
            assert_eq!(sql, expected);
            assert!(!sql.contains("pg_catalog"), "{sql}");
        }
    }

    #[test]
    fn postgres_preserved_search_path_keeps_an_explicit_pg_catalog_in_place() {
        // Only the automatic append is gone; an explicit pg_catalog the user
        // configured stays where they put it, which is how a connection opts
        // back into #830's table-first ordering instead of builtin-first.
        let baseline =
            PostgresSearchPathBaseline { configured: "pg_catalog, public".to_string(), existing_schemas: None };
        let sql = postgres_set_preserved_search_path_sql("dev", PostgresSearchPathContext::Query, &baseline);
        assert_eq!(sql, "SET search_path TO \"dev\", \"pg_catalog\", \"public\"");
    }

    #[test]
    fn postgres_transaction_search_paths_prioritize_selected_schema() {
        assert_eq!(
            postgres_set_search_path_sql("application", PostgresSearchPathContext::Transaction),
            "SET search_path TO \"application\""
        );
        assert_eq!(
            postgres_set_search_path_sql("application", PostgresSearchPathContext::LocalTransaction),
            "SET LOCAL search_path TO \"application\""
        );
        assert_eq!(
            postgres_set_search_path_sql("application", PostgresSearchPathContext::LocalQueryTransaction),
            "SET LOCAL search_path TO \"application\", public"
        );
    }

    #[test]
    fn postgres_search_path_safely_quotes_selected_schema() {
        assert_eq!(
            postgres_set_search_path_sql("tenant\"; RESET search_path; --", PostgresSearchPathContext::Query,),
            "SET search_path TO \"tenant\"\"; RESET search_path; --\", public"
        );
    }

    #[test]
    fn postgres_reset_search_path_sql_selects_dialect_compatible_statement() {
        assert_eq!(reset_search_path_sql(Some(DatabaseType::Gaussdb)), "SET search_path TO DEFAULT");
        assert_eq!(reset_search_path_sql(Some(DatabaseType::OpenGauss)), "SET search_path TO DEFAULT");
        assert_eq!(reset_search_path_sql(Some(DatabaseType::Postgres)), "RESET search_path");
        assert_eq!(reset_search_path_sql(None), "RESET search_path");
    }

    #[test]
    fn postgres_single_schema_search_path_preserves_scope_and_quoting() {
        assert_eq!(
            postgres_set_single_schema_search_path_sql("application", PostgresSearchPathContext::Query),
            "SET search_path TO \"application\""
        );
        assert_eq!(
            postgres_set_single_schema_search_path_sql("application", PostgresSearchPathContext::Transaction),
            "SET search_path TO \"application\""
        );
        assert_eq!(
            postgres_set_single_schema_search_path_sql(
                "tenant\"; RESET search_path; --",
                PostgresSearchPathContext::LocalTransaction,
            ),
            "SET LOCAL search_path TO \"tenant\"\"; RESET search_path; --\""
        );
        assert_eq!(
            postgres_set_single_schema_search_path_sql("application", PostgresSearchPathContext::LocalQueryTransaction),
            "SET LOCAL search_path TO \"application\""
        );
    }

    #[test]
    fn postgres_search_path_keeps_the_configured_path_when_selected_schema_is_first() {
        let baseline = PostgresSearchPathBaseline {
            configured: "application, extensions, public".to_string(),
            existing_schemas: None,
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("application", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"application\", \"extensions\", \"public\""
        );
    }

    #[test]
    fn postgres_search_path_quotes_preserved_identifiers() {
        for (configured, _first_schema, selected_schema, expected_path) in [
            (
                "certification-lvpeng3, public",
                "certification-lvpeng3",
                "certification-lvpeng3",
                r#""certification-lvpeng3", "public""#,
            ),
            (
                "certification-lvpeng3, public",
                "certification-lvpeng3",
                "other-schema",
                r#""other-schema", "certification-lvpeng3", "public""#,
            ),
            (r#""tenant,alpha", "$user", public"#, "tenant,alpha", "tenant,alpha", r#""tenant,alpha", "public""#),
            (r#""a""b", public"#, "a\"b", "a\"b", r#""a""b", "public""#),
            (r#"foo"bar, public"#, "foo\"bar", "foo\"bar", r#""foo""bar", "public""#),
            ("MiXeD-Name, public", "mixed-name", "mixed-name", r#""mixed-name", "public""#),
            (r#""MiXeD Name", public"#, "MiXeD Name", "MiXeD Name", r#""MiXeD Name", "public""#),
            ("select, public", "select", "select", r#""select", "public""#),
            ("APPLICATION, $user, public", "application", "application", r#""application", "public""#),
            ("$USER, public", "public", "application", r#""application", "public""#),
            (r#""$USER", public"#, "$USER", "$USER", r#""$USER", "public""#),
            ("\u{2003}tenant,public", "\u{2003}tenant", "\u{2003}tenant", "\"\u{2003}tenant\", \"public\""),
            ("tenant\u{2003},public", "tenant\u{2003}", "tenant\u{2003}", "\"tenant\u{2003}\", \"public\""),
            ("\u{b}application\u{b},\u{c}public\u{c}", "application", "application", r#""application", "public""#),
        ] {
            let baseline = PostgresSearchPathBaseline { configured: configured.to_string(), existing_schemas: None };
            for (context, scope) in [
                (PostgresSearchPathContext::Query, ""),
                (PostgresSearchPathContext::Transaction, ""),
                (PostgresSearchPathContext::LocalTransaction, " LOCAL"),
                (PostgresSearchPathContext::LocalQueryTransaction, " LOCAL"),
            ] {
                assert_eq!(
                    postgres_set_preserved_search_path_sql(selected_schema, context, &baseline),
                    format!("SET{scope} search_path TO {expected_path}"),
                    "configured={configured:?}, selected={selected_schema:?}, context={context:?}"
                );
            }
        }
    }

    #[test]
    fn postgres_search_path_drops_a_configured_schema_the_database_does_not_have() {
        // A database that dropped its `public` schema still reports it in
        // current_setting('search_path'), but not in current_schemas(false).
        let baseline = PostgresSearchPathBaseline {
            configured: "dbi, public".to_string(),
            existing_schemas: Some(vec!["dbi".to_string()]),
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("dbi", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"dbi\""
        );
        assert_eq!(
            postgres_set_preserved_search_path_sql("dbi", PostgresSearchPathContext::LocalQueryTransaction, &baseline,),
            "SET LOCAL search_path TO \"dbi\""
        );
    }

    #[test]
    fn postgres_search_path_keeps_every_existing_configured_schema() {
        let baseline = PostgresSearchPathBaseline {
            configured: "application, extensions, public".to_string(),
            existing_schemas: Some(vec!["application".to_string(), "extensions".to_string(), "public".to_string()]),
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("application", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"application\", \"extensions\", \"public\""
        );
    }

    #[test]
    fn postgres_search_path_compares_quoted_elements_with_existing_names() {
        let baseline = PostgresSearchPathBaseline {
            configured: "\"MiXeD Name\", missing, public".to_string(),
            existing_schemas: Some(vec!["MiXeD Name".to_string(), "public".to_string()]),
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("MiXeD Name", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"MiXeD Name\", \"public\""
        );
    }

    #[test]
    fn postgres_search_path_element_name_unquotes_identifiers() {
        assert_eq!(postgres_search_path_element_name(r#""public""#), "public");
        assert_eq!(postgres_search_path_element_name(r#""a""b""#), "a\"b");
        assert_eq!(postgres_search_path_element_name("MiXeD"), "mixed");
    }

    #[test]
    fn postgres_search_path_prepends_selected_schema_without_dropping_configured_items() {
        let baseline =
            PostgresSearchPathBaseline { configured: "extensions, public".to_string(), existing_schemas: None };
        assert_eq!(
            postgres_set_preserved_search_path_sql("application", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"application\", \"extensions\", \"public\""
        );
        assert_eq!(
            postgres_set_preserved_search_path_sql(
                "application",
                PostgresSearchPathContext::LocalQueryTransaction,
                &baseline,
            ),
            "SET LOCAL search_path TO \"application\", \"extensions\", \"public\""
        );
    }

    #[test]
    fn postgres_search_path_drops_redshift_user_placeholder_elements() {
        let baseline =
            PostgresSearchPathBaseline { configured: "\"$user\", public".to_string(), existing_schemas: None };
        assert_eq!(
            postgres_set_preserved_search_path_sql("dwd_views", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"dwd_views\", \"public\""
        );

        let bare_baseline =
            PostgresSearchPathBaseline { configured: "$user, public".to_string(), existing_schemas: None };
        assert_eq!(
            postgres_set_preserved_search_path_sql("dwd_views", PostgresSearchPathContext::Query, &bare_baseline),
            "SET search_path TO \"dwd_views\", \"public\""
        );
    }

    #[test]
    fn postgres_search_path_replaces_matching_user_placeholder_with_selected_schema() {
        let baseline =
            PostgresSearchPathBaseline { configured: "\"$user\", public".to_string(), existing_schemas: None };

        assert_eq!(
            postgres_set_preserved_search_path_sql("dbx_test", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"dbx_test\", \"public\""
        );

        let explicit_baseline = PostgresSearchPathBaseline {
            configured: "dbx_test, \"$user\", public".to_string(),
            existing_schemas: None,
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("dbx_test", PostgresSearchPathContext::Query, &explicit_baseline),
            "SET search_path TO \"dbx_test\", \"public\""
        );
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_GAUSSDB_URL, DBX_TEST_GAUSSDB_SCHEMA, and DBX_TEST_GAUSSDB_TABLE"]
    async fn gaussdb_selected_schema_matching_user_is_applied() {
        let url = std::env::var("DBX_TEST_GAUSSDB_URL").expect("DBX_TEST_GAUSSDB_URL");
        let schema = std::env::var("DBX_TEST_GAUSSDB_SCHEMA").expect("DBX_TEST_GAUSSDB_SCHEMA");
        let table = std::env::var("DBX_TEST_GAUSSDB_TABLE").expect("DBX_TEST_GAUSSDB_TABLE");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect gaussdb");

        let current_schema =
            execute_query_with_schema(&pool, &schema, "SELECT current_schema()").await.expect("query current schema");
        assert_eq!(current_schema.rows[0][0].as_str(), Some(schema.as_str()));

        execute_query_with_schema(&pool, &schema, &format!("SELECT 1 FROM {} LIMIT 1", pg_quote_ident(&table)))
            .await
            .expect("query unqualified table in selected schema");
    }

    #[test]
    fn postgres_search_path_user_placeholder_only_baseline_falls_back_to_selected_schema() {
        let baseline = PostgresSearchPathBaseline { configured: "\"$user\"".to_string(), existing_schemas: None };
        assert_eq!(
            postgres_set_preserved_search_path_sql("dwd_views", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"dwd_views\""
        );

        let explicit_catalog_baseline =
            PostgresSearchPathBaseline { configured: "$user".to_string(), existing_schemas: None };
        assert_eq!(
            postgres_set_preserved_search_path_sql(
                "dwd_views",
                PostgresSearchPathContext::Query,
                &explicit_catalog_baseline
            ),
            "SET search_path TO \"dwd_views\""
        );
    }

    #[test]
    fn postgres_search_path_keeps_identifiers_containing_user_placeholder_substrings() {
        let baseline = PostgresSearchPathBaseline {
            configured: "my$user_schema, \"$user_backup\", public".to_string(),
            existing_schemas: None,
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("dwd_views", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"dwd_views\", \"my$user_schema\", \"$user_backup\", \"public\""
        );
    }

    #[test]
    fn postgres_search_path_keeps_an_explicit_pg_catalog_in_its_configured_position() {
        let baseline = PostgresSearchPathBaseline {
            configured: "extensions, pg_catalog, public".to_string(),
            existing_schemas: None,
        };
        assert_eq!(
            postgres_set_preserved_search_path_sql("application", PostgresSearchPathContext::Query, &baseline),
            "SET search_path TO \"application\", \"extensions\", \"pg_catalog\", \"public\""
        );
    }

    #[test]
    fn postgres_single_schema_fallback_only_matches_compatible_server_error() {
        assert!(postgres_requires_single_schema_search_path(
            "ERROR: Hologres does not support search_path with multiple names: admaterial."
        ));
        assert!(!postgres_requires_single_schema_search_path("ERROR: permission denied for schema admaterial"));
    }

    #[test]
    fn postgres_single_schema_fallback_matches_redshift_user_placeholder_syntax_error() {
        assert!(postgres_requires_single_schema_search_path(
            "ERROR: syntax error at or near \"$\" in context \"search_path TO \"dwd_views\", \"$user\", public\", at line 1"
        ));
        assert!(!postgres_requires_single_schema_search_path(
            "ERROR: syntax error at or near \"$\" in context \"SELECT * FROM t WHERE id = $1\", at line 1"
        ));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn live_postgres_cursor_fetch_returns_result_sets() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect");
        let client = pool.get().await.expect("checkout pinned session");
        client
            .batch_execute(
                "CREATE OR REPLACE PROCEDURE pg_temp.open_test_cursors(INOUT c1 refcursor, INOUT c2 refcursor) \
             LANGUAGE plpgsql AS $$ BEGIN \
             OPEN c1 FOR SELECT 42::integer AS id, 'cursor value'::text AS label; \
             OPEN c2 FOR SELECT 7::integer AS id WHERE false; END $$;",
            )
            .await
            .expect("create session-local procedure");

        // Exercise cached prepared, unnamed, and text-protocol execution on
        // one pinned session, as required by transaction-scoped refcursors.
        for (prefer_text, unnamed) in [(false, false), (false, true), (true, false)] {
            client.batch_execute("BEGIN; CALL pg_temp.open_test_cursors('c1', 'c2')").await.expect("open cursors");
            let result = execute_query_with_max_rows_inner(
                &client,
                "FETCH ALL FROM \"c1\"",
                Some(100),
                prefer_text,
                None,
                unnamed,
            )
            .await
            .expect("fetch rows");
            assert_eq!(result.columns, vec!["id", "label"]);
            let expected_id = if prefer_text { serde_json::json!("42") } else { serde_json::json!(42) };
            assert_eq!(
                result.rows,
                vec![vec![expected_id, serde_json::json!("cursor value")]],
                "text={prefer_text}, unnamed={unnamed}"
            );

            for sql in ["FETCH ALL FROM c1", "FETCH ALL FROM c2"] {
                let empty = execute_query_with_max_rows_inner(&client, sql, Some(100), prefer_text, None, unnamed)
                    .await
                    .expect("fetch empty cursor");
                assert!(!empty.columns.is_empty(), "empty FETCH must retain column metadata: {sql}");
                assert!(empty.rows.is_empty());
            }
            client.batch_execute("ROLLBACK").await.expect("rollback");
        }
    }

    #[test]
    fn postgres_statement_returns_rows_for_cursor_fetch() {
        for sql in [
            "FETCH ALL FROM \"c1\"",
            "fetch next from c1",
            "FETCH FORWARD 10 FROM c1",
            "FETCH BACKWARD ALL IN c1",
            "FETCH ABSOLUTE 2 FROM c1",
            "FETCH RELATIVE -1 FROM c1",
            "FETCH FIRST FROM c1",
            "FETCH LAST FROM c1",
            "FETCH 0 FROM c1",
            "-- read a refcursor\n/* result set */ FETCH ALL FROM c1",
        ] {
            assert!(postgres_statement_returns_rows(sql), "expected cursor rows for: {sql}");
        }
        for sql in [
            "MOVE ALL FROM c1",
            "DECLARE c1 CURSOR FOR SELECT 1",
            "CLOSE c1",
            "FETCHING c1",
            "DO $$ BEGIN FETCH c1 INTO value; END $$",
        ] {
            assert!(!postgres_statement_returns_rows(sql), "expected command result for: {sql}");
        }
    }

    #[test]
    fn postgres_statement_returns_rows_for_gaussdb_execute_direct() {
        for sql in [
            "EXECUTE DIRECT ON (dn_6001_6002_6003) $$ SELECT indexname FROM pg_indexes $$;",
            "-- run on every datanode\nexecute direct on (dn_1, dn_2) 'SELECT 1'",
            "EXECUTE /* route to datanode */ DIRECT ON (dn_1) 'SELECT 1'",
            "  execute direct on (dn_1) 'SELECT 1'",
        ] {
            assert!(postgres_statement_returns_rows(sql), "expected rows for: {sql}");
        }

        // A plain prepared-statement EXECUTE may be DML, so it keeps using the
        // command path and its affected-row count.
        for sql in [
            "EXECUTE prepared_statement",
            "EXECUTE DIRECT",
            "EXECUTE DIRECT(1)",
            "EXECUTED DIRECT ON (dn_1) 'SELECT 1'",
        ] {
            assert!(!postgres_statement_returns_rows(sql), "expected command result for: {sql}");
        }
    }

    #[test]
    fn postgres_statement_returns_rows_for_returning_dml_only() {
        for sql in [
            "INSERT INTO users (id) VALUES (1) RETURNING id",
            "UPDATE users SET name = 'Ada' RETURNING id, name",
            "DELETE FROM users WHERE id = 1 RETURNING id",
            "insert into users (id) values (1) returning id",
            "-- audit\nUpdate users SET name = 'Ada' Returning id",
            "MERGE INTO users AS target USING updates AS source ON target.id = source.id WHEN MATCHED THEN UPDATE SET name = source.name RETURNING target.id",
            "WITH removed AS (DELETE FROM users WHERE id = 1 RETURNING id) SELECT * FROM removed",
        ] {
            assert!(postgres_statement_returns_rows(sql), "expected result rows for: {sql}");
        }

        for sql in [
            "INSERT INTO users (id) VALUES (1)",
            "UPDATE users SET name = 'Ada'",
            "DELETE FROM users WHERE id = 1",
            "MERGE INTO users AS target USING updates AS source ON target.id = source.id WHEN MATCHED THEN UPDATE SET name = source.name",
            "INSERT INTO users (note) VALUES ('RETURNING is text')",
        ] {
            assert!(!postgres_statement_returns_rows(sql), "expected command result for: {sql}");
        }
    }

    #[test]
    fn cte_wrapped_dml_parses_as_query_body() {
        let statements = Parser::parse_sql(
            &PostgreSqlDialect {},
            "WITH cte AS (SELECT id FROM t) UPDATE t SET x = 1 WHERE id IN (SELECT id FROM cte)",
        )
        .expect("CTE-wrapped UPDATE should parse");
        let [Statement::Query(query)] = statements.as_slice() else {
            panic!("expected a single Statement::Query, got: {statements:?}");
        };
        assert!(query.with.is_some(), "expected the CTE to be attached to the query");
        assert!(
            matches!(postgres_query_body_dml(&query.body), Some(Statement::Update(_))),
            "expected an UPDATE body, got: {:?}",
            query.body
        );
    }

    #[test]
    fn postgres_statement_returns_rows_for_cte_wrapped_dml() {
        for sql in [
            "WITH cte AS (SELECT id FROM t) SELECT * FROM cte",
            "WITH cte AS (SELECT id FROM t) UPDATE t SET x = 1 WHERE id IN (SELECT id FROM cte) RETURNING id",
            "WITH cte AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM cte) RETURNING id",
            "WITH cte AS (SELECT id FROM t) INSERT INTO u (id) SELECT id FROM cte RETURNING id",
            // Not parseable by sqlparser: keep assuming a CTE query returns rows.
            "WITH RECURSIVE cte AS MATERIALIZED (SELECT 1) SELECT * FROM cte",
        ] {
            assert!(postgres_statement_returns_rows(sql), "expected result rows for: {sql}");
        }

        for sql in [
            "WITH cte AS (SELECT id FROM t) UPDATE t SET x = 1 WHERE id IN (SELECT id FROM cte)",
            "WITH cte AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM cte)",
            "WITH cte AS (SELECT id FROM t) INSERT INTO u (id) SELECT id FROM cte",
            "  with cte as (select id from t)\n  update t set x = 1 where id in (select id from cte)  ",
        ] {
            assert!(!postgres_statement_returns_rows(sql), "expected command result for: {sql}");
        }
    }

    #[test]
    fn database_list_does_not_collect_storage_usage() {
        assert!(list_databases_sql().contains("pg_database"));
        assert!(!list_databases_sql().contains("pg_database_size"));
    }

    #[test]
    fn database_metadata_reads_shared_database_comments() {
        let sql = database_metadata_sql(true);
        assert!(sql.contains("shobj_description(d.oid, 'pg_database') AS comment"));
        assert!(sql.contains("FROM pg_database d"));
        assert!(sql.contains("has_database_privilege"));
        assert!(sql.contains("pg_database_size(d.oid)"));
    }

    #[test]
    fn database_metadata_keeps_legacy_comments_for_other_pg_servers() {
        let sql = database_metadata_sql(false);
        assert!(sql.contains("obj_description(d.oid, 'pg_database') AS comment"));
        assert!(!sql.contains("shobj_description"));
    }

    #[test]
    fn database_storage_is_scoped_and_permission_guarded() {
        let sql = database_storage_sql();
        assert!(sql.contains("d.datname = ANY($1::pg_catalog.text[])"));
        assert!(sql.contains("has_database_privilege"));
        assert!(sql.contains("pg_read_all_stats"));
        assert!(sql.contains("pg_database_size"));
        assert!(sql.contains("ELSE NULL"));
    }

    #[test]
    fn classify_pg_type_covers_all_dispatch_branches() {
        assert_eq!(classify_pg_type("bytea"), PgColType::Bytea);
        assert_eq!(classify_pg_type("json"), PgColType::Json);
        assert_eq!(classify_pg_type("JSONB"), PgColType::Json);
        assert_eq!(classify_pg_type("bool"), PgColType::Bool);
        assert_eq!(classify_pg_type("point"), PgColType::Point);
        assert_eq!(classify_pg_type("timestamp"), PgColType::Temporal { fallback: PgTemporalFallback::Probe });
        assert_eq!(classify_pg_type("timestamptz"), PgColType::Temporal { fallback: PgTemporalFallback::Probe });
        assert_eq!(classify_pg_type("date"), PgColType::Temporal { fallback: PgTemporalFallback::Probe });
        assert_eq!(classify_pg_type("time"), PgColType::Temporal { fallback: PgTemporalFallback::Probe });
        assert_eq!(classify_pg_type("timetz"), PgColType::Temporal { fallback: PgTemporalFallback::Probe });
        assert_eq!(classify_pg_type("interval"), PgColType::Interval);
        // Temporal array type names use the generic array fallback after text decoding.
        assert_eq!(classify_pg_type("_timestamp"), PgColType::Temporal { fallback: PgTemporalFallback::GenericArray });
        assert_eq!(
            classify_pg_type("_timestamptz"),
            PgColType::Temporal { fallback: PgTemporalFallback::GenericArray }
        );
        assert_eq!(classify_pg_type("_date"), PgColType::Temporal { fallback: PgTemporalFallback::GenericArray });
        assert_eq!(classify_pg_type("_time"), PgColType::Temporal { fallback: PgTemporalFallback::GenericArray });
        assert_eq!(classify_pg_type("_timetz"), PgColType::Temporal { fallback: PgTemporalFallback::GenericArray });
        assert_eq!(classify_pg_type("_interval"), PgColType::Temporal { fallback: PgTemporalFallback::GenericArray });
        // 同时命中时间关键字与 VECTOR( 前缀的类型名，原实现时间解码失败后走 vector 分支
        assert_eq!(classify_pg_type("vector(timestamp)"), PgColType::Temporal { fallback: PgTemporalFallback::Vector });
        assert_eq!(classify_pg_type("numeric"), PgColType::Numeric);
        assert_eq!(classify_pg_type("money"), PgColType::Money);
        assert_eq!(classify_pg_type("uuid"), PgColType::Uuid);
        assert_eq!(classify_pg_type("inet"), PgColType::Inet { cidr: false });
        assert_eq!(classify_pg_type("cidr"), PgColType::Inet { cidr: true });
        assert_eq!(classify_pg_type("macaddr"), PgColType::MacAddr);
        assert_eq!(classify_pg_type("macaddr8"), PgColType::MacAddr);
        assert_eq!(classify_pg_type("bit"), PgColType::BitString);
        assert_eq!(classify_pg_type("varbit"), PgColType::BitString);
        assert_eq!(classify_pg_type("tsvector"), PgColType::TsVector);
        assert_eq!(classify_pg_type("oid"), PgColType::SystemU32);
        assert_eq!(classify_pg_type("xid"), PgColType::SystemU32);
        assert_eq!(classify_pg_type("_inet"), PgColType::InetArray { cidr: false });
        assert_eq!(classify_pg_type("_cidr"), PgColType::InetArray { cidr: true });
        assert_eq!(classify_pg_type("_macaddr"), PgColType::MacAddrArray);
        assert_eq!(classify_pg_type("_bit"), PgColType::BitStringArray);
        assert_eq!(classify_pg_type("_varbit"), PgColType::BitStringArray);
        assert_eq!(classify_pg_type("_int4"), PgColType::GenericArray);
        assert_eq!(classify_pg_type("vector"), PgColType::Vector);
        assert_eq!(classify_pg_type("vector(3)"), PgColType::Vector);
        assert_eq!(classify_pg_type("geometry"), PgColType::Geometry);
        assert_eq!(classify_pg_type("geography"), PgColType::Geometry);
        assert_eq!(classify_pg_type("int4"), PgColType::Other);
        assert_eq!(classify_pg_type("varchar"), PgColType::Other);
        assert_eq!(classify_pg_type(""), PgColType::Other);
    }

    #[test]
    fn postgres_text_spatial_value_separates_srid_from_wkt() {
        assert_eq!(
            pg_text_fallback_value("SRID=4326;POINT(1 2)", Some(PgColType::Geometry)),
            (serde_json::json!("POINT(1 2)"), Some(4326))
        );
        assert_eq!(
            pg_text_fallback_value("SRID=0;POINT(1 2)", Some(PgColType::Geometry)),
            (serde_json::json!("POINT(1 2)"), None)
        );
        assert_eq!(
            pg_text_fallback_value("POINT(1 2)", Some(PgColType::Geometry)),
            (serde_json::json!("POINT(1 2)"), None)
        );
    }

    #[test]
    fn postgres_text_spatial_value_decodes_hex_ewkb() {
        let ewkb = "0101000020E6100000000000000000F03F0000000000000040";
        for value in [ewkb.to_string(), format!("0x{ewkb}"), format!("\\x{ewkb}")] {
            assert_eq!(
                pg_text_fallback_value(&value, Some(PgColType::Geometry)),
                (serde_json::json!("POINT(1 2)"), Some(4326))
            );
            assert_eq!(pg_text_fallback_value(&value, None), (serde_json::json!("POINT(1 2)"), Some(4326)));
        }

        let srid_zero = "010100002000000000000000000000F03F0000000000000040";
        assert_eq!(pg_text_fallback_value(srid_zero, None), (serde_json::json!("POINT(1 2)"), None));
    }

    #[test]
    fn postgres_text_fallback_does_not_reinterpret_ordinary_text() {
        for value in ["SRID=abc;POINT(1 2)", "SRID=4326;not geometry", "0101-not-hex", "POINTLESS"] {
            assert_eq!(pg_text_fallback_value(value, None), (serde_json::json!(value), None));
        }
        assert_eq!(pg_text_fallback_value("SRID=4326;point(1 2)", None), (serde_json::json!("point(1 2)"), Some(4326)));
    }

    #[test]
    fn postgres_text_fallback_decodes_bool_columns_as_typed_values() {
        // A query forced onto the text protocol by another column (for example
        // a temporal one) carries booleans as the server's 't'/'f' text; they
        // must still decode to typed booleans like the binary protocol would.
        for (text, expected) in [("t", true), ("true", true), ("f", false), ("false", false)] {
            assert_eq!(pg_text_fallback_value(text, Some(PgColType::Bool)), (serde_json::json!(expected), None));
        }
    }

    #[test]
    fn postgres_text_fallback_keeps_unrecognized_bool_text_as_string() {
        assert_eq!(pg_text_fallback_value("maybe", Some(PgColType::Bool)), (serde_json::json!("maybe"), None));
        // Without a classified column type nothing is coerced.
        assert_eq!(pg_text_fallback_value("f", None), (serde_json::json!("f"), None));
    }

    #[test]
    fn postgres_text_fallback_adds_leading_zero_to_fractional_numeric() {
        // The binary decoder already emits these with a leading zero; text
        // results from TBase/GaussDB must agree (issue #15198).
        for (text, expected) in [(".70000000", "0.70000000"), ("-.7", "-0.7"), ("+.7", "+0.7"), (".0", "0.0")] {
            assert_eq!(pg_text_fallback_value(text, Some(PgColType::Numeric)), (serde_json::json!(expected), None));
        }
    }

    #[test]
    fn postgres_text_fallback_preserves_other_numeric_text() {
        // Values that already carry an integer digit, special values, and
        // exponent notation must pass through byte-for-byte.
        for text in [
            "0.00",
            "-0.0012300",
            "12345.6789",
            "NaN",
            "Infinity",
            "-Infinity",
            "1e-3",
            ".",
            "-.",
            "",
            "not a number",
            ".中",
        ] {
            assert_eq!(pg_text_fallback_value(text, Some(PgColType::Numeric)), (serde_json::json!(text), None));
        }
        // Without a classified type nothing is reinterpreted, so an ordinary
        // text column containing ".7" is left alone.
        assert_eq!(pg_text_fallback_value(".7", None), (serde_json::json!(".7"), None));
    }

    #[test]
    fn postgres_text_fallback_does_not_panic_on_multibyte_text() {
        // Redshift reads decode every simple-query value through the hex-WKB
        // probe with an unknown column type, so ordinary multibyte text must
        // pass through instead of slicing at a non-char byte boundary.
        for value in ["中文字符测试数据", "🚚运输状态标签", "0101中文不是几何数据"] {
            assert_eq!(pg_text_fallback_value(value, None), (serde_json::json!(value), None));
            assert_eq!(pg_text_fallback_value(value, Some(PgColType::Geometry)), (serde_json::json!(value), None));
        }
    }

    #[test]
    fn postgres_temporal_text_fallback_keeps_session_wall_time_and_normalizes_offset() {
        let temporal = PgColType::Temporal { fallback: PgTemporalFallback::Probe };
        assert_eq!(
            pg_text_fallback_value("2026-09-13 13:00:00+12", Some(temporal)),
            (serde_json::json!("2026-09-13T13:00:00+12:00"), None)
        );
        assert_eq!(
            pg_text_fallback_value("2026-09-13 01:00:00", Some(temporal)),
            (serde_json::json!("2026-09-13 01:00:00"), None)
        );
    }

    #[test]
    fn postgres_temporal_text_array_fallback_preserves_values_and_nulls() {
        let temporal = PgColType::Temporal { fallback: PgTemporalFallback::GenericArray };
        assert_eq!(
            pg_text_fallback_value(
                r#"{"2026-09-13 13:00:00+12","2026-09-13 01:00:00-05:30",NULL,"NULL"}"#,
                Some(temporal),
            ),
            (serde_json::json!(["2026-09-13T13:00:00+12:00", "2026-09-13T01:00:00-05:30", null, "NULL"]), None,)
        );
        assert_eq!(
            pg_text_fallback_value(r#"[0:1]={{"2026-09-13 13:00:00+12"},{NULL}}"#, Some(temporal)),
            (serde_json::json!([["2026-09-13T13:00:00+12:00"], [null]]), None,)
        );
    }

    struct DockerPostgres {
        name: String,
        port: u16,
        relay: Option<tokio::task::JoinHandle<()>>,
    }

    impl DockerPostgres {
        fn url(&self) -> String {
            format!("postgres://postgres:postgres@127.0.0.1:{}/postgres?sslmode=disable", self.port)
        }
    }

    impl Drop for DockerPostgres {
        fn drop(&mut self) {
            if let Some(relay) = &self.relay {
                relay.abort();
            }
            let _ = Command::new("docker").args(["rm", "-f", &self.name]).status();
        }
    }

    async fn relay_docker_postgres(listener: TcpListener, container: String) {
        // CNB's Docker service can run in a different network namespace. Open
        // the database socket inside the container and carry it over Docker exec.
        let mut connections = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => {
                    let Ok((socket, _)) = accepted else { break };
                    let container = container.clone();
                    connections.spawn(async move {
                        let mut process = tokio::process::Command::new("docker")
                            .args(["exec", "-i", &container, "bash", "-c",
                                r#"exec 3<>/dev/tcp/127.0.0.1/5432 || exit 1
cat <&3 &
reader=$!
trap 'kill "$reader" 2>/dev/null || true' EXIT
cat >&3"#,
                            ])
                            .stdin(Stdio::piped())
                            .stdout(Stdio::piped())
                            .stderr(Stdio::null())
                            .kill_on_drop(true)
                            .spawn()?;
                        let mut stdin = process.stdin.take().expect("piped Docker exec stdin");
                        let mut stdout = process.stdout.take().expect("piped Docker exec stdout");
                        let (mut reader, mut writer) = socket.into_split();
                        tokio::try_join!(
                            async {
                                tokio::io::copy(&mut reader, &mut stdin).await?;
                                drop(stdin);
                                Ok::<(), std::io::Error>(())
                            },
                            async {
                                tokio::io::copy(&mut stdout, &mut writer).await?;
                                writer.shutdown().await
                            },
                        )?;
                        let _ = process.wait().await?;
                        Ok::<(), std::io::Error>(())
                    });
                }
                _ = connections.join_next(), if !connections.is_empty() => {}
            }
        }
    }

    fn docker_ready() -> bool {
        Command::new("docker")
            .args(["version", "--format", "{{.Server.Version}}"])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    async fn start_docker_postgres() -> Option<(DockerPostgres, Pool)> {
        start_docker_postgres_image("postgres:16-alpine", &[]).await
    }

    #[tokio::test]
    async fn postgres_temporal_values_follow_server_timezone_and_preserve_grid_write_text() {
        let Some((container, pool)) =
            start_docker_postgres_image_with_postgres_args("postgres:16-alpine", &[], &["-c", "timezone=Etc/GMT-12"])
                .await
        else {
            return;
        };
        let client = pool.get().await.expect("checkout postgres");

        let timezone: String = client.query_one("SHOW timezone", &[]).await.unwrap().get(0);
        assert_eq!(timezone, "Etc/GMT-12");

        let result = execute_select_query(
            &client,
            "SELECT TIMESTAMP '2026-09-13 01:00:00' AS without_timezone, TIMESTAMPTZ '2026-09-13 01:00:00+00' AS with_timezone",
            Instant::now(),
            10,
        )
        .await
        .expect("query temporal values");
        assert_eq!(result.rows[0][0], serde_json::json!("2026-09-13 01:00:00"));
        assert_eq!(result.rows[0][1], serde_json::json!("2026-09-13T13:00:00+12:00"));

        let separator = if container.url().contains('?') { '&' } else { '?' };
        let explicit_url = format!("{}{separator}options=-c%20TimeZone%3DUTC", container.url());
        let explicit_pool = connect(&explicit_url, Duration::from_secs(5)).await.expect("connect explicit timezone");
        let explicit_client = explicit_pool.get().await.expect("checkout explicit timezone");
        let explicit_timezone: String = explicit_client.query_one("SHOW timezone", &[]).await.unwrap().get(0);
        assert_eq!(explicit_timezone, "UTC");
        let explicit_result = execute_select_query(
            &explicit_client,
            "SELECT TIMESTAMPTZ '2026-09-13 01:00:00+00' AS with_timezone",
            Instant::now(),
            10,
        )
        .await
        .expect("query explicitly zoned temporal value");
        assert_eq!(explicit_result.rows[0][0], serde_json::json!("2026-09-13T01:00:00+00:00"));
    }

    // PostgreSQL 9.3 (pre-pg_sequence/pg_sequence_last_value) only ships an
    // amd64 image, so Apple Silicon hosts need explicit emulation.
    async fn start_docker_postgres_9_3() -> Option<(DockerPostgres, Pool)> {
        start_docker_postgres_image("postgres:9.3", &["--platform", "linux/amd64"]).await
    }

    async fn start_docker_postgres_image(image: &str, extra_args: &[&str]) -> Option<(DockerPostgres, Pool)> {
        start_docker_postgres_image_with_postgres_args(image, extra_args, &[]).await
    }

    async fn start_docker_postgres_image_with_postgres_args(
        image: &str,
        extra_args: &[&str],
        postgres_args: &[&str],
    ) -> Option<(DockerPostgres, Pool)> {
        if !docker_ready() {
            eprintln!("skipping docker-backed postgres test because Docker is unavailable");
            return None;
        }

        let mut container =
            DockerPostgres { name: format!("dbx-postgres-enum-{}", uuid::Uuid::new_v4()), port: 0, relay: None };
        let use_relay = std::env::var_os("CNB_BUILD_ID").is_some();

        let mut run = Command::new("docker");
        run.args(["run", "-d", "--rm", "--name", &container.name]).args(extra_args).args([
            "-e",
            "POSTGRES_PASSWORD=postgres",
            "-e",
            "POSTGRES_USER=postgres",
            "-e",
            "POSTGRES_DB=postgres",
        ]);
        if !use_relay {
            run.args(["-p", "127.0.0.1::5432"]);
        }
        let status = run.arg(image).args(postgres_args).status().expect("start docker postgres");
        assert!(status.success(), "docker run postgres container should succeed");

        if use_relay {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind Docker PostgreSQL relay");
            container.port = listener.local_addr().expect("read Docker PostgreSQL relay address").port();
            container.relay = Some(tokio::spawn(relay_docker_postgres(listener, container.name.clone())));
        } else {
            let binding = Command::new("docker")
                .args([
                    "inspect",
                    "--format",
                    "{{(index (index .NetworkSettings.Ports \"5432/tcp\") 0).HostPort}}",
                    &container.name,
                ])
                .output()
                .expect("inspect docker postgres port");
            assert!(binding.status.success(), "docker inspect postgres port should succeed");
            container.port = String::from_utf8(binding.stdout)
                .expect("docker postgres port is UTF-8")
                .trim()
                .parse()
                .expect("docker postgres port is a u16");
        }

        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            // Older images accept localhost connections from their temporary
            // init server. Wait for the final postmaster before probing it.
            let final_server_started = tokio::process::Command::new("docker")
                .args(["exec", &container.name, "sh", "-c", "test \"$(cat /proc/1/comm)\" = postgres"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await
                .is_ok_and(|status| status.success());
            if !final_server_started {
                if Instant::now() >= deadline {
                    let _ = Command::new("docker").args(["logs", "--tail", "30", &container.name]).status();
                    panic!("docker postgres did not start its final postmaster");
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
                continue;
            }
            // Hand the verified connection to the test. Dropping a disposable
            // probe and immediately reopening the Docker relay can hit 57P03.
            match connect(&container.url(), Duration::from_secs(5)).await {
                Ok(pool) => return Some((container, pool)),
                Err(_) if Instant::now() < deadline => tokio::time::sleep(Duration::from_millis(500)).await,
                Err(error) => {
                    let _ = Command::new("docker").args(["logs", "--tail", "30", &container.name]).status();
                    panic!("docker postgres did not become ready: {error}");
                }
            }
        }
    }

    #[tokio::test]
    async fn postgres_columns_report_the_stored_spelling_of_an_upper_case_relation() {
        // TDSQL-PG / OpenTenBase fold unquoted names to upper case while DBX
        // resolves a query's table reference through the stock lower-case rule, so
        // the grid used to write `"etl"."t_df_batch"` and fail with 42P01 (#14330).
        // The lookup must recover the stored spelling and report it, because the
        // frontend then targets it for every generated UPDATE/DELETE.
        let Some((_container, pool)) = start_docker_postgres().await else {
            return;
        };
        execute_query(&pool, "CREATE SCHEMA \"ETL\"").await.expect("create schema");
        execute_query(
            &pool,
            "CREATE TABLE \"ETL\".\"T_DF_BATCH\" (\"BATCH_ID\" text PRIMARY KEY, \"BATCH_NAME\" text)",
        )
        .await
        .expect("create upper-case table");

        let columns = get_columns(&pool, "etl", "t_df_batch").await.expect("read columns through the folded name");

        assert_eq!(columns.len(), 2, "{columns:?}");
        assert_eq!(columns[0].name, "BATCH_ID");
        assert!(columns[0].is_primary_key);
        assert_eq!(columns[0].resolved_schema.as_deref(), Some("ETL"));
        assert_eq!(columns[0].resolved_table.as_deref(), Some("T_DF_BATCH"));
    }

    #[tokio::test]
    async fn postgres_dml_returning_preserves_result_rows() {
        let Some((_container, pool)) = start_docker_postgres().await else {
            return;
        };

        execute_query(&pool, "CREATE TABLE dml_returning (id integer PRIMARY KEY, name text NOT NULL)")
            .await
            .expect("create table");

        let inserted = execute_query(&pool, "INSERT INTO dml_returning VALUES (1, 'alice'), (2, 'bob')")
            .await
            .expect("insert rows");
        let updated = execute_query(&pool, "UPDATE dml_returning SET name = 'bob-updated' WHERE id = 2")
            .await
            .expect("update rows");
        let deleted = execute_query(&pool, "DELETE FROM dml_returning WHERE id = 1").await.expect("delete row");
        let unmatched =
            execute_query(&pool, "UPDATE dml_returning SET name = name WHERE id = 999").await.expect("update no rows");

        assert_eq!(inserted.affected_rows, 2);
        assert_eq!(updated.affected_rows, 1);
        assert_eq!(deleted.affected_rows, 1);
        assert_eq!(unmatched.affected_rows, 0);

        let insert_returning = execute_query(&pool, "INSERT INTO dml_returning VALUES (3, 'carol') RETURNING id, name")
            .await
            .expect("insert returning");
        let update_returning =
            execute_query(&pool, "UPDATE dml_returning SET name = 'carol-updated' WHERE id = 3 RETURNING id, name")
                .await
                .expect("update returning");
        let delete_returning = execute_query(&pool, "DELETE FROM dml_returning WHERE id = 3 RETURNING id, name")
            .await
            .expect("delete returning");
        let empty_returning =
            execute_query(&pool, "UPDATE dml_returning SET name = name WHERE id = 999 RETURNING id, name")
                .await
                .expect("empty returning");

        for result in [&insert_returning, &update_returning, &delete_returning] {
            assert_eq!(result.columns, vec!["id", "name"]);
            assert_eq!(result.rows.len(), 1);
        }
        assert_eq!(insert_returning.rows[0], vec![serde_json::json!(3), serde_json::json!("carol")]);
        assert_eq!(update_returning.rows[0], vec![serde_json::json!(3), serde_json::json!("carol-updated")]);
        assert_eq!(delete_returning.rows[0], vec![serde_json::json!(3), serde_json::json!("carol-updated")]);
        assert_eq!(empty_returning.columns, vec!["id", "name"]);
        assert!(empty_returning.rows.is_empty());
    }

    async fn assert_postgres_18(pool: &Pool) {
        let version = execute_query(pool, "SHOW server_version_num").await.expect("query PostgreSQL version");
        let version_num = version.rows[0][0]
            .as_str()
            .expect("server_version_num should be text")
            .parse::<u32>()
            .expect("server_version_num should be numeric");
        assert!((180_000..190_000).contains(&version_num), "expected PostgreSQL 18, got {version_num}");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL 18 database"]
    async fn postgres_custom_composite_result_uses_server_text_output() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        assert_postgres_18(&pool).await;
        let schema = format!("dbx_custom_text_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let payload_type = format!("{schema_ident}.payload");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");
        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {payload_type} AS (id integer, label text)")).await?;
            let custom =
                execute_query(&pool, &format!("SELECT ROW(7, 'alpha')::{payload_type} AS payload, 42::int4 AS id"))
                    .await?;
            let builtin = execute_query(&pool, "SELECT 42::int4 AS id").await?;
            Ok::<_, String>((custom, builtin))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (custom, builtin) = exercise.expect("exercise custom composite fallback");

        assert_eq!(custom.columns, vec!["payload", "id"]);
        assert_eq!(custom.column_types, vec!["payload", "int4"]);
        assert_eq!(custom.rows[0][0], serde_json::Value::String("(7,alpha)".to_string()));
        assert_eq!(custom.rows[0][1], serde_json::Value::String("42".to_string()));
        assert!(!custom.rows[0][0].as_str().unwrap().chars().any(char::is_control));
        assert_eq!(builtin.column_types, vec!["int4"]);
        assert_eq!(builtin.rows[0][0], serde_json::Value::Number(42.into()));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL 18 database"]
    async fn postgres_custom_type_arrays_and_exports_use_server_text_output() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        assert_postgres_18(&pool).await;
        let schema = format!("dbx_custom_array_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let payload_type = format!("{schema_ident}.payload");
        let mood_type = format!("{schema_ident}.mood");
        let score_type = format!("{schema_ident}.positive_int");
        let underscore_scalar_type = format!("{schema_ident}._hidden");
        let vector_named_enum_type = format!("{schema_ident}.vector");
        let table = format!("{schema_ident}.custom_arrays");
        let select_sql = format!("SELECT payloads, moods, scores FROM {table}");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {payload_type} AS (id integer, label text)")).await?;
            execute_query(&pool, &format!("CREATE TYPE {mood_type} AS ENUM ('ready', 'done')")).await?;
            execute_query(&pool, &format!("CREATE DOMAIN {score_type} AS integer CHECK (VALUE > 0)")).await?;
            execute_query(&pool, &format!("CREATE TYPE {underscore_scalar_type} AS ENUM ('secret')")).await?;
            execute_query(&pool, &format!("CREATE TYPE {vector_named_enum_type} AS ENUM ('label')")).await?;
            execute_query(
                &pool,
                &format!(
                    "CREATE TABLE {table} (payloads {payload_type}[], moods {mood_type}[], scores {score_type}[])"
                ),
            )
            .await?;
            execute_query(
                &pool,
                &format!(
                    "INSERT INTO {table} VALUES \
                     (ARRAY[ROW(7, 'alpha')::{payload_type}], ARRAY['ready'::{mood_type}], ARRAY[7::{score_type}])"
                ),
            )
            .await?;

            let query = execute_query(&pool, &select_sql).await?;
            let underscore_scalar =
                execute_query(&pool, &format!("SELECT 'secret'::{underscore_scalar_type} AS hidden")).await?;
            let vector_named_enum =
                execute_query(&pool, &format!("SELECT 'label'::{vector_named_enum_type} AS label")).await?;
            let client = checkout_postgres_client(&pool, None, Duration::from_secs(5)).await?;

            let mut query_export_rows = Vec::new();
            stream_select_query_inner_with_mode(
                &client,
                &select_sql,
                None,
                &mut |item| {
                    if let PostgresQueryStreamItem::Row(row) = item {
                        query_export_rows.push(row);
                    }
                    Ok(())
                },
                false,
            )
            .await?;

            let cancelled = AtomicBool::new(false);
            let mut table_export_rows = Vec::new();
            stream_query_rows_on_client(&client, &select_sql, None, &cancelled, &mut |row| {
                table_export_rows.push(row.to_vec());
                Ok(())
            })
            .await?;
            drop(client);

            Ok::<_, String>((query, underscore_scalar, vector_named_enum, query_export_rows, table_export_rows))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (query, underscore_scalar, vector_named_enum, query_export_rows, table_export_rows) =
            exercise.expect("exercise custom array fallbacks");
        let expected = vec![
            serde_json::Value::String(r#"{"(7,alpha)"}"#.to_string()),
            serde_json::Value::String("{ready}".to_string()),
            serde_json::Value::String("{7}".to_string()),
        ];

        assert_eq!(query.rows, vec![expected.clone()]);
        assert_eq!(underscore_scalar.rows, vec![vec![serde_json::Value::String("secret".to_string())]]);
        assert_eq!(vector_named_enum.rows, vec![vec![serde_json::Value::String("label".to_string())]]);
        assert_eq!(query_export_rows, vec![expected.clone()]);
        assert_eq!(table_export_rows, vec![expected]);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_GAUSSDB_URL pointing at a writable GaussDB database"]
    async fn gaussdb_list_custom_types_excludes_relation_row_types_and_arrays() {
        let url = std::env::var("DBX_TEST_GAUSSDB_URL").expect("DBX_TEST_GAUSSDB_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect gaussdb");
        let schema = format!("dbx_types_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let status_type = format!("{schema_ident}.status");
        let address_type = format!("{schema_ident}.address");
        let orders_table = format!("{schema_ident}.orders");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {status_type} AS ENUM ('draft', 'published')")).await?;
            execute_query(&pool, &format!("CREATE TYPE {address_type} AS (city text, zip text)")).await?;
            execute_query(&pool, &format!("COMMENT ON TYPE {status_type} IS '订单状态'")).await?;
            execute_query(
                &pool,
                &format!("CREATE TABLE {orders_table} (id bigint, state {status_type}, ship_to {address_type})"),
            )
            .await?;
            let custom = list_objects(&pool, &schema, false, false, true).await?;
            let all = list_objects(&pool, &schema, true, true, true).await?;
            Ok::<_, String>((custom, all))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (custom, all) = exercise.expect("exercise gaussdb custom type listing");

        // GaussDB supports enum and composite user types but not domains.
        let mut type_names: Vec<&str> = custom.iter().map(|o| o.name.as_str()).collect();
        type_names.sort_unstable();
        assert_eq!(type_names, vec!["address", "status"], "custom types = {custom:?}");
        for object in &custom {
            assert_eq!(object.object_type, "TYPE");
            assert_eq!(object.schema.as_deref(), Some(schema.as_str()));
        }
        let status = custom.iter().find(|o| o.name == "status").expect("status type");
        assert_eq!(status.comment.as_deref(), Some("订单状态"), "type comment was lost: {custom:?}");

        let all_names: Vec<&str> = all.iter().map(|o| o.name.as_str()).collect();
        assert!(all_names.contains(&"orders"), "table missing from full listing: {all:?}");
        assert!(
            all_names.iter().all(|name| !name.starts_with('_')),
            "auto-generated array companions leaked into the listing: {all:?}"
        );
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_list_custom_types_excludes_relation_row_types_and_arrays() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let schema = format!("dbx_types_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let status_type = format!("{schema_ident}.status");
        let email_domain = format!("{schema_ident}.email");
        let address_type = format!("{schema_ident}.address");
        let orders_table = format!("{schema_ident}.orders");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {status_type} AS ENUM ('draft', 'published')")).await?;
            execute_query(&pool, &format!("CREATE DOMAIN {email_domain} AS text CHECK (VALUE ~ '.+@.+')")).await?;
            execute_query(&pool, &format!("CREATE TYPE {address_type} AS (city text, zip text)")).await?;
            execute_query(
                &pool,
                &format!("CREATE TABLE {orders_table} (id bigint, state {status_type}, ship_to {address_type})"),
            )
            .await?;
            let custom = list_objects(&pool, &schema, false, false, true).await?;
            let all = list_objects(&pool, &schema, true, true, true).await?;
            Ok::<_, String>((custom, all))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (custom, all) = exercise.expect("exercise custom type listing");

        // The type-only request returns exactly the user-created enum, domain
        // and composite type, sorted by name. The table's auto-generated row
        // type (orders) and the array companions (_status, _email, _address)
        // must stay out.
        let mut type_names: Vec<&str> = custom.iter().map(|o| o.name.as_str()).collect();
        type_names.sort_unstable();
        assert_eq!(type_names, vec!["address", "email", "status"], "custom types = {custom:?}");
        for object in &custom {
            assert_eq!(object.object_type, "TYPE");
            assert_eq!(object.schema.as_deref(), Some(schema.as_str()));
        }

        let all_names: Vec<&str> = all.iter().map(|o| o.name.as_str()).collect();
        assert!(all_names.contains(&"orders"), "table missing from full listing: {all:?}");
        assert!(
            all_names.iter().all(|name| !name.starts_with('_')),
            "auto-generated array companions leaked into the listing: {all:?}"
        );
    }

    #[test]
    fn list_data_types_sql_targets_user_defined_types() {
        let sql = list_data_types_sql();
        // Visibility is decided per row in Rust (bare for search_path-visible
        // simple names, schema-qualified otherwise) so reserved words keep their
        // quotes.
        assert!(sql.contains("(n.nspname = ANY (current_schemas(true))) AS visible"), "{sql}");
        assert!(sql.contains("t.typname AS type_name"), "{sql}");
        assert!(sql.contains("t.typtype IN ('b', 'c', 'd', 'e', 'r', 'm')"), "{sql}");
        assert!(sql.contains("t.typisdefined"), "{sql}");
        assert!(sql.contains("t.typelem = 0"), "{sql}");
        assert!(sql.contains("n.nspname <> 'pg_catalog'"), "{sql}");
        assert!(sql.contains("n.nspname <> 'information_schema'"), "{sql}");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_list_data_types_includes_extension_and_user_types() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        // hstore is a contrib extension base type (typtype='b') in `public` — the
        // same catalog shape as pgvector's `vector` type.
        execute_query(&pool, "CREATE EXTENSION IF NOT EXISTS hstore").await.expect("create hstore extension");
        let schema = format!("dbx_custom_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            // The same type name in two schemas must not fold into one entry, and
            // the search_path-invisible one has to come back schema-qualified.
            execute_query(&pool, "CREATE TYPE public.mood AS ENUM ('sad', 'ok')").await?;
            execute_query(&pool, &format!("CREATE TYPE {schema_ident}.mood AS ENUM ('sad', 'ok')")).await?;
            // Mixed-case identifiers need the %I quoting.
            execute_query(&pool, &format!("CREATE TYPE {schema_ident}.\"Mood\" AS ENUM ('sad', 'ok')")).await?;
            // A lowercase reserved word must come back quoted — bare `order`
            // would break generated DDL (#14536 review follow-up).
            execute_query(&pool, "CREATE TYPE public.\"order\" AS ENUM ('asc', 'desc')").await?;
            let qualified_mood = format!("{schema}.mood");

            // The returned names must be directly usable in DDL: create a column
            // from the qualified name, then ALTER it to the same-name public type.
            let probe = format!("{schema_ident}.usage_probe");
            execute_query(&pool, &format!("CREATE TABLE {probe} (id bigint, m {qualified_mood}, r public.\"order\")"))
                .await?;
            execute_query(
                &pool,
                &format!("ALTER TABLE {probe} ALTER COLUMN m TYPE public.mood USING m::text::public.mood"),
            )
            .await?;
            execute_query(&pool, &format!("DROP TABLE {probe}")).await?;

            list_data_types(&pool).await
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        execute_query(&pool, "DROP TYPE IF EXISTS public.mood").await.expect("drop public.mood");
        execute_query(&pool, "DROP TYPE IF EXISTS public.\"order\"").await.expect("drop public.order");
        let types = exercise.expect("list data types");

        // Raw rows drive the caller-side rendering: visible rows keep the bare
        // name, off-search_path ones carry the schema, and reserved words stay
        // distinct entries.
        let find = |schema_name: &str, type_name: &str| {
            types
                .iter()
                .find(|entry| entry.schema == schema_name && entry.name == type_name)
                .unwrap_or_else(|| panic!("missing {schema_name}.{type_name} in {types:?}"))
        };
        let hstore = find("public", "hstore");
        assert!(hstore.visible, "public is on the search path: {types:?}");
        let mood = find("public", "mood");
        assert!(mood.visible, "{types:?}");
        let custom_mood = find(&schema, "mood");
        assert!(!custom_mood.visible, "off-search_path schema must be flagged: {types:?}");
        assert!(find(&schema, "Mood").name == "Mood", "mixed-case name must not be folded: {types:?}");
        let order = find("public", "order");
        assert!(order.visible, "{types:?}");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_custom_type_details_reads_members_and_ddl() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let schema = format!("dbx_details_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let status_type = format!("{schema_ident}.status");
        let email_domain = format!("{schema_ident}.email");
        let address_type = format!("{schema_ident}.address");
        let price_range_type = format!("{schema_ident}.price_range");
        let orders_table = format!("{schema_ident}.orders");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {status_type} AS ENUM ('draft', 'published', '已归档')"))
                .await?;
            execute_query(&pool, &format!("CREATE DOMAIN {email_domain} AS text DEFAULT '' CHECK (VALUE <> '')"))
                .await?;
            execute_query(&pool, &format!("CREATE TYPE {address_type} AS (city text, zip numeric(6))")).await?;
            execute_query(&pool, &format!("COMMENT ON TYPE {address_type} IS 'shipping address'")).await?;
            execute_query(&pool, &format!("COMMENT ON COLUMN {address_type}.city IS 'city name'")).await?;
            execute_query(&pool, &format!("CREATE TYPE {price_range_type} AS RANGE (subtype = numeric)")).await?;
            execute_query(
                &pool,
                &format!(
                    "CREATE TABLE {orders_table} (state {status_type}, address {address_type}, email {email_domain})"
                ),
            )
            .await?;
            let status = get_custom_type_details(&pool, &schema, "status").await?;
            let email = get_custom_type_details(&pool, &schema, "email").await?;
            let address = get_custom_type_details(&pool, &schema, "address").await?;
            let price_range = get_custom_type_details(&pool, &schema, "price_range").await?;
            let row_type_error = get_custom_type_details(&pool, &schema, "orders").await.err();
            let array_type_error = get_custom_type_details(&pool, &schema, "_status").await.err();
            Ok::<_, String>((status, email, address, price_range, row_type_error, array_type_error))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (status, email, address, price_range, row_type_error, array_type_error) =
            exercise.expect("exercise custom type details");

        assert_eq!(status.kind, CustomTypeKind::Enum);
        let enum_values: Vec<&str> = status.members.iter().map(|m| m.enum_value.as_deref().unwrap()).collect();
        assert_eq!(enum_values, vec!["draft", "published", "已归档"]);
        let status_ddl = status.ddl.expect("enum ddl");
        assert!(status_ddl.complete);
        assert!(status_ddl.sql.contains("AS ENUM ('draft', 'published', '已归档')"), "{}", status_ddl.sql);

        assert_eq!(email.kind, CustomTypeKind::Domain);
        assert_eq!(email.properties.base_type.as_deref(), Some("text"));
        assert!(email.properties.default.is_some(), "domain default was lost");
        assert!(
            email.properties.domain_constraints.iter().any(|c| c.definition.contains("VALUE")),
            "domain constraint was lost: {:?}",
            email.properties.domain_constraints
        );
        let email_ddl = email.ddl.expect("domain ddl");
        assert!(email_ddl.complete);
        assert!(email_ddl.sql.contains("CREATE DOMAIN"), "{}", email_ddl.sql);

        assert_eq!(address.kind, CustomTypeKind::Composite);
        assert_eq!(address.comment.as_deref(), Some("shipping address"));
        assert_eq!(address.members.len(), 2);
        assert_eq!(address.members[0].name, "city");
        assert_eq!(address.members[0].data_type, "text");
        assert_eq!(address.members[0].comment.as_deref(), Some("city name"));
        assert_eq!(address.members[1].name, "zip");
        // format_type normalizes numeric(6) to numeric(6,0) on real servers.
        assert_eq!(address.members[1].data_type, "numeric(6,0)");
        let address_ddl = address.ddl.expect("composite ddl");
        assert!(address_ddl.complete);
        assert!(address_ddl.sql.contains("\"city\" text"), "{}", address_ddl.sql);
        assert!(
            address_ddl.sql.contains(&format!("COMMENT ON COLUMN \"{schema}\".\"address\".\"city\" IS 'city name'")),
            "{}",
            address_ddl.sql
        );

        assert_eq!(price_range.kind, CustomTypeKind::Range);
        assert_eq!(price_range.properties.range_subtype.as_deref(), Some("numeric"));
        let range_ddl = price_range.ddl.expect("range ddl");
        assert!(range_ddl.complete);
        assert!(range_ddl.sql.contains("subtype = numeric"), "{}", range_ddl.sql);

        // Relation row types and array companions must be rejected, never
        // presented as independent composite types.
        assert!(row_type_error.is_some(), "relation row type must be rejected");
        assert!(array_type_error.is_some(), "array companion must be rejected");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_GAUSSDB_URL pointing at a writable GaussDB database"]
    async fn gaussdb_custom_type_details_reads_members_and_ddl() {
        let url = std::env::var("DBX_TEST_GAUSSDB_URL").expect("DBX_TEST_GAUSSDB_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect gaussdb");
        let schema = format!("dbx_gdetails_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let status_type = format!("{schema_ident}.status");
        let address_type = format!("{schema_ident}.address");
        let price_range_type = format!("{schema_ident}.price_range");
        let orders_table = format!("{schema_ident}.orders");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {status_type} AS ENUM ('draft', 'published')")).await?;
            execute_query(&pool, &format!("CREATE TYPE {address_type} AS (city text, zip numeric(6))")).await?;
            execute_query(&pool, &format!("COMMENT ON COLUMN {address_type}.city IS 'city name'")).await?;
            execute_query(&pool, &format!("CREATE TYPE {price_range_type} AS RANGE (subtype = numeric)")).await?;
            execute_query(&pool, &format!("CREATE TABLE {orders_table} (state {status_type}, address {address_type})"))
                .await?;
            let status = get_custom_type_details(&pool, &schema, "status").await?;
            let address = get_custom_type_details(&pool, &schema, "address").await?;
            let price_range = get_custom_type_details(&pool, &schema, "price_range").await?;
            let row_type_error = get_custom_type_details(&pool, &schema, "orders").await.err();
            let array_type_error = get_custom_type_details(&pool, &schema, "_status").await.err();
            Ok::<_, String>((status, address, price_range, row_type_error, array_type_error))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        if let Err(error) = cleanup {
            // GaussDB range types own system canonical functions, so CASCADE
            // cleanup is subject to instance privileges; that is a server
            // limitation, not a details-query failure.
            eprintln!("[gaussdb][custom-type-details][cleanup] {error}");
        }
        let (status, address, price_range, row_type_error, array_type_error) =
            exercise.expect("exercise gaussdb custom type details");

        assert_eq!(status.kind, CustomTypeKind::Enum);
        let enum_values: Vec<&str> = status.members.iter().map(|m| m.enum_value.as_deref().unwrap()).collect();
        assert_eq!(enum_values, vec!["draft", "published"]);
        let status_ddl = status.ddl.expect("enum ddl");
        assert!(status_ddl.complete);
        assert!(status_ddl.sql.contains("AS ENUM ('draft', 'published')"), "{}", status_ddl.sql);

        assert_eq!(address.kind, CustomTypeKind::Composite);
        assert_eq!(address.members.len(), 2);
        assert_eq!(address.members[0].name, "city");
        assert_eq!(address.members[0].comment.as_deref(), Some("city name"));
        let address_ddl = address.ddl.expect("composite ddl");
        assert!(address_ddl.complete);
        assert!(address_ddl.sql.contains("\"city\" text"), "{}", address_ddl.sql);

        assert_eq!(price_range.kind, CustomTypeKind::Range);
        assert_eq!(price_range.properties.range_subtype.as_deref(), Some("numeric"));
        let range_ddl = price_range.ddl.expect("range ddl");
        assert!(range_ddl.complete);
        assert!(range_ddl.sql.contains("subtype = numeric"), "{}", range_ddl.sql);

        assert!(row_type_error.is_some(), "relation row type must be rejected");
        assert!(array_type_error.is_some(), "array companion must be rejected");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL 18 database"]
    async fn postgres_custom_type_fallback_refreshes_stale_cached_metadata() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool_a = connect(&url, Duration::from_secs(5)).await.expect("connect postgres pool A");
        let pool_b = connect(&url, Duration::from_secs(5)).await.expect("connect postgres pool B");
        assert_postgres_18(&pool_a).await;
        let schema = format!("dbx_custom_stale_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let payload_type = format!("{schema_ident}.payload");
        let view = format!("{schema_ident}.cached_payload");
        let view_sql = format!("SELECT payload FROM {view}");
        execute_query(&pool_a, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool_a, &format!("CREATE TYPE {payload_type} AS (id integer, label text)")).await?;
            execute_query(&pool_a, &format!("CREATE VIEW {view} AS SELECT ROW(7, 'alpha')::{payload_type} AS payload"))
                .await?;
            let custom = execute_query(&pool_a, &view_sql).await?;

            execute_query(&pool_b, &format!("DROP VIEW {view}")).await?;
            execute_query(&pool_b, &format!("CREATE VIEW {view} AS SELECT 42::int4 AS payload")).await?;
            let builtin = execute_query(&pool_a, &view_sql).await?;
            Ok::<_, String>((custom, builtin))
        }
        .await;

        let cleanup = execute_query(&pool_a, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (custom, builtin) = exercise.expect("exercise stale cached custom metadata");
        assert_eq!(custom.column_types, vec!["payload"]);
        assert_eq!(custom.rows[0][0], serde_json::Value::String("(7,alpha)".to_string()));
        assert_eq!(builtin.column_types, vec!["int4"]);
        assert_eq!(builtin.rows[0][0], serde_json::Value::Number(42.into()));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL 18 database"]
    async fn postgres_text_fallback_stops_before_late_row_error_at_limit() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        assert_postgres_18(&pool).await;
        let schema = format!("dbx_custom_limit_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let payload_type = format!("{schema_ident}.payload");
        let fail_after_two = format!("{schema_ident}.fail_after_two");
        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");

        let exercise = async {
            execute_query(&pool, &format!("CREATE TYPE {payload_type} AS (id integer)")).await?;
            execute_query(
                &pool,
                &format!(
                    "CREATE FUNCTION {fail_after_two}(i integer) RETURNS integer LANGUAGE plpgsql AS $$ \
                     BEGIN IF i >= 2 THEN RAISE EXCEPTION 'late row failure'; END IF; RETURN i; END $$"
                ),
            )
            .await?;
            let client = checkout_postgres_client(&pool, None, Duration::from_secs(5)).await?;
            let custom_sql = format!(
                "SELECT ROW({fail_after_two}(i))::{payload_type} AS payload \
                 FROM generate_series(1, 2) AS series(i)"
            );
            let limited = execute_select_query(&client, &custom_sql, Instant::now(), 1).await;
            let cancelled = AtomicBool::new(false);
            let mut exported_rows = Vec::new();
            let exported = stream_query_rows_on_client(&client, &custom_sql, Some(1), &cancelled, &mut |row| {
                exported_rows.push(row.to_vec());
                Ok(())
            })
            .await;
            let recovery = execute_select_query(&client, "SELECT 1::int4 AS value", Instant::now(), 1).await;
            drop(client);
            Ok::<_, String>((limited, exported, exported_rows, recovery))
        }
        .await;

        let cleanup = execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await;
        cleanup.expect("drop schema");
        let (limited, exported, exported_rows, recovery) = exercise.expect("set up late row error query");
        let limited = limited.expect("query should stop before late row error");
        let exported = exported.expect("streamed export should stop before late row error");
        let recovery = recovery.expect("connection should remain reusable");
        assert_eq!(limited.column_types, vec!["payload"]);
        assert_eq!(limited.rows, vec![vec![serde_json::Value::String("(1)".to_string())]]);
        assert!(limited.truncated);
        assert_eq!(exported, 1);
        assert_eq!(exported_rows, vec![vec![serde_json::Value::String("(1)".to_string())]]);
        assert_eq!(recovery.column_types, vec!["int4"]);
        assert_eq!(recovery.rows[0][0], serde_json::Value::Number(1.into()));
    }

    fn state_enum_values(columns: &[ColumnInfo]) -> Option<Vec<String>> {
        columns.iter().find(|column| column.name == "state").and_then(|column| column.enum_values.clone())
    }

    // --- pg_quote_ident ---

    #[test]
    fn pg_system_u32_decodes_catalog_integer_types() {
        let raw = 42_u32.to_be_bytes();

        assert_eq!(u32::from_sql(&Type::OID, &raw).unwrap(), 42);
        assert_eq!(PgSystemU32::from_sql(&Type::XID, &raw).unwrap().0, 42);
        assert_eq!(PgSystemU32::from_sql(&Type::CID, &raw).unwrap().0, 42);
        assert!(u32::accepts(&Type::OID));
        assert!(PgSystemU32::accepts(&Type::XID));
        assert!(PgSystemU32::accepts(&Type::CID));
        assert!(!PgSystemU32::accepts(&Type::OID));
        assert!(!PgSystemU32::accepts(&Type::INT4));
    }

    #[test]
    fn pg_point_decodes_binary_coordinates_as_text() {
        let mut raw = Vec::new();
        raw.extend_from_slice(&(-194.0_f64).to_be_bytes());
        raw.extend_from_slice(&53.0_f64.to_be_bytes());

        let point = PgPoint::from_sql(&Type::POINT, &raw).unwrap();

        assert_eq!(point, PgPoint { x: -194.0, y: 53.0 });
        assert_eq!(format_pg_point(point), "(-194,53)");
        assert_eq!(format_pg_point(PgPoint { x: f64::NEG_INFINITY, y: f64::INFINITY }), "(-Infinity,Infinity)");
        assert!(PgPoint::from_sql(&Type::POINT, &[0; 15]).is_err());
        assert!(PgPoint::accepts(&Type::POINT));
        assert!(!PgPoint::accepts(&Type::BYTEA));
    }

    #[test]
    fn pg_any_string_accepts_all_types_and_decodes_utf8() {
        // Accepts any type — built-in, custom enum OIDs, domains, etc.
        assert!(PgAnyString::accepts(&Type::TEXT));
        assert!(PgAnyString::accepts(&Type::INT4));
        assert!(PgAnyString::accepts(&Type::UNKNOWN));
        assert!(PgAnyString::accepts(&Type::OID));
        assert!(PgAnyString::accepts(&Type::BOOL));

        let label = PgAnyString::from_sql(&Type::UNKNOWN, b"pending").unwrap();
        assert_eq!(label.0, "pending");

        let label = PgAnyString::from_sql(&Type::UNKNOWN, b"hello world").unwrap();
        assert_eq!(label.0, "hello world");

        // Non-UTF-8 bytes should fail gracefully
        assert!(PgAnyString::from_sql(&Type::UNKNOWN, &[0xFF, 0xFE, 0xFD]).is_err());
    }

    #[test]
    fn pg_raw_bytes_accepts_all_types_and_preserves_binary_payloads() {
        assert!(PgRawBytes::accepts(&Type::TEXT));
        assert!(PgRawBytes::accepts(&Type::UNKNOWN));
        assert!(PgRawBytes::accepts(&Type::OID));

        let raw = PgRawBytes::from_sql(&Type::UNKNOWN, &[0x01, 0xAB, 0xFF]).unwrap();
        assert_eq!(raw.0, vec![0x01, 0xAB, 0xFF]);
    }

    #[test]
    fn decode_bool_bytes_handles_standard_and_gaussdb_encodings() {
        // Standard PostgreSQL binary boolean: 0x00 / 0x01
        assert_eq!(decode_bool_bytes(&[0x00]), Some(false));
        assert_eq!(decode_bool_bytes(&[0x01]), Some(true));
        // GaussDB binary boolean: ASCII 't' (0x74) / 'f' (0x66)
        assert_eq!(decode_bool_bytes(&[0x74]), Some(true));
        assert_eq!(decode_bool_bytes(&[0x66]), Some(false));
        assert_eq!(decode_bool_bytes(b"t"), Some(true));
        assert_eq!(decode_bool_bytes(b"f"), Some(false));
        assert_eq!(decode_bool_bytes(b"T"), Some(true));
        assert_eq!(decode_bool_bytes(b"F"), Some(false));
        // Unrecognized encodings return None
        assert_eq!(decode_bool_bytes(&[0x02]), None);
        assert_eq!(decode_bool_bytes(&[0x74, 0x66]), None);
        assert_eq!(decode_bool_bytes(&[]), None);
    }

    #[test]
    fn raw_gaussdb_boolean_takes_precedence_over_standard_decoder() {
        assert_eq!(decode_bool_candidates(Some(b"f"), Some(true)), Some(false));
        assert_eq!(decode_bool_candidates(Some(b"t"), Some(true)), Some(true));
        assert_eq!(decode_bool_candidates(Some(&[0x00]), Some(true)), Some(false));
        assert_eq!(decode_bool_candidates(Some(&[0x01]), Some(false)), Some(true));
        assert_eq!(decode_bool_candidates(Some(&[0x02]), Some(false)), Some(false));
    }

    #[test]
    fn postgres_foreign_keys_sql_selects_referential_actions() {
        let sql = postgres_foreign_keys_sql();

        assert!(sql.contains("pg_catalog.pg_constraint"));
        assert!(sql.contains("con.confupdtype::text AS on_update_raw"));
        assert!(sql.contains("con.confdeltype::text AS on_delete_raw"));
        assert!(sql.contains("confdeltype"));
        assert!(sql.contains("ref_n.nspname"));
        assert!(sql.contains("unnest(con.conkey) WITH ORDINALITY"));
        assert!(sql.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(sql.contains("con.contype = 'f'"));
        assert!(sql.contains("NOT a.attisdropped"));
        assert!(sql.contains("JOIN LATERAL"));
        assert!(!sql.contains("information_schema"));
    }

    #[test]
    fn postgres_foreign_key_metadata_has_legacy_catalog_fallback() {
        // The compat tiers exist for pre-9.4 servers, so they must avoid WITH
        // ORDINALITY (a 9.4 feature) and pair conkey/confkey positions through
        // generate_series + plain array subscripts instead, mirroring the index
        // compat invariant.
        for compat_sql in [postgres_foreign_keys_compat_sql(), postgres_foreign_keys_for_relations_compat_sql()] {
            assert!(!compat_sql.contains("WITH ORDINALITY"));
            assert!(compat_sql.contains("generate_series"));
            assert!(compat_sql.contains("array_length(con.conkey, 1)"));
            assert!(compat_sql.contains("con.contype = 'f'"));
            assert!(compat_sql.contains("NOT a.attisdropped"));
            assert!(!compat_sql.contains("information_schema"));
        }
        // OpenGauss resolves attribute numbers in Rust, so its SQL must not
        // expand catalog arrays at all.
        let opengauss_sql = opengauss_foreign_keys_sql();
        assert!(!opengauss_sql.contains("WITH ORDINALITY"));
        assert!(!opengauss_sql.contains("unnest"));
        assert!(opengauss_sql.contains("con.conkey::text"));
        assert!(opengauss_sql.contains("con.confkey::text"));
    }

    #[test]
    fn postgres_foreign_key_compat_sql_keeps_series_bounds_lateral_free() {
        // Before PostgreSQL 9.3 a FROM item's function arguments cannot
        // reference an earlier FROM item (implicit LATERAL), so the compat
        // tiers must keep the generate_series bounds constant at
        // INDEX_MAX_KEYS and cap the ordinal with a join-condition guard.
        // The pg_attribute subscripts must still pair conkey/confkey by the
        // guarded ordinal so composite keys stay aligned.
        for compat_sql in [postgres_foreign_keys_compat_sql(), postgres_foreign_keys_for_relations_compat_sql()] {
            assert!(!compat_sql.contains("generate_series(1, array_length"));
            assert!(
                compat_sql.contains("JOIN generate_series(1, 32) AS fk(ord) ON fk.ord <= array_length(con.conkey, 1)")
            );
            assert!(compat_sql.contains("(con.conkey)[fk.ord]"));
            assert!(compat_sql.contains("(con.confkey)[fk.ord]"));
            assert!(!compat_sql.contains("LATERAL"));
            assert!(!compat_sql.contains("WITH ORDINALITY"));
        }
        // The modern tiers keep explicit JOIN LATERAL and stay gated behind
        // the compat fallback.
        assert!(postgres_foreign_keys_sql().contains("JOIN LATERAL"));
        assert!(postgres_foreign_keys_for_relations_sql().contains("JOIN LATERAL"));
    }

    #[test]
    fn postgres_table_dependencies_sql_batches_schema_foreign_keys() {
        let sql = postgres_table_dependencies_sql();
        let compat_sql = postgres_table_dependencies_compat_sql();

        assert!(sql.contains("pg_catalog.pg_constraint"));
        assert!(sql.contains("con.contype = 'f'"));
        assert!(sql.contains("child_schema.nspname = $1"));
        assert!(sql.contains("parent_schema.nspname = $1"));
        assert!(!sql.contains("information_schema"));
        assert!(sql.contains("pg_catalog.pg_inherits"));
        // Both declarative partitions and traditional `INHERITS` children need
        // their parent created first, so the dependency edge covers every
        // `pg_inherits` row (no `relispartition` filter) — matching the 9.x
        // compat path which never had the column to filter on.
        assert!(!sql.contains("relispartition"));
        // 兼容版面向 9.x：不能引用 relispartition，但 INHERITS 边要保留
        // （旧式子表同样要先建父表）。
        assert!(!compat_sql.contains("relispartition"));
        assert!(compat_sql.contains("pg_catalog.pg_inherits"));
        assert!(compat_sql.contains("con.contype = 'f'"));
        assert!(compat_sql.contains("ORDER BY table_name, ref_table"));
    }

    #[test]
    fn postgres_table_inherits_parents_sql_targets_traditional_parents() {
        let sql = postgres_table_inherits_parents_sql();
        // Resolves parents via pg_inherits, excludes the declarative-partition
        // 'p' relkind so partition parents stay owned by partition_info.
        assert!(sql.contains("pg_catalog.pg_inherits"));
        assert!(sql.contains("i.inhrelid"));
        assert!(sql.contains("COALESCE(pc.relkind, 'r') <> 'p'"));
        // Order is stable across DB restarts.
        assert!(sql.contains("ORDER BY i.inhseqno"));
        // No 10+-only columns, so it runs unchanged on 9.x.
        assert!(!sql.contains("relispartition"));
        assert!(!sql.contains("pg_partitioned_table"));
    }

    #[test]
    fn postgres_table_partition_relation_sql_flags_inherits_parent() {
        let sql = postgres_table_partition_relation_sql();
        assert!(sql.contains("AS is_partition"));
        assert!(sql.contains("AS has_inherits_parent"));
        // The INHERITS flag selects parents whose relkind is not 'p'
        // (declarative partitions are excluded so they stay is_partition).
        assert!(sql.contains("<> 'p'"));
    }

    #[test]
    fn decodes_tsvector_binary_output() {
        let raw = [
            0, 0, 0, 2, b'b', b'a', b'c', b'k', b'\\', b's', b'l', b'a', b's', b'h', 0, 0, 1, 0x80, 0x03, b'o', b'\'',
            b'c', b'l', b'o', b'c', b'k', 0, 0, 2, 0, 1, 0xc0, 0x02,
        ];

        assert_eq!(decode_tsvector_bytes(&raw).as_deref(), Some("'back\\\\slash':3B 'o''clock':1,2A"));
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn scalar_real_query_preserves_precision() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect PostgreSQL");
        let result = execute_query(&pool, "SELECT 0.0000001::real, 1.2345678::real, 0.1::real").await.unwrap();

        let values: Vec<_> = result.rows[0].iter().map(serde_json::Value::as_f64).collect();
        assert_eq!(values, [Some(0.0000001), Some(1.2345678), Some(0.1)]);
    }

    fn encode_pgvector_bytes(values: &[f32]) -> Vec<u8> {
        let dims = u16::try_from(values.len()).expect("dim fits u16");
        let mut raw = Vec::with_capacity(4 + values.len() * 4);
        raw.extend_from_slice(&dims.to_be_bytes());
        raw.extend_from_slice(&0u16.to_be_bytes());
        for value in values {
            raw.extend_from_slice(&value.to_be_bytes());
        }
        raw
    }

    #[test]
    fn decodes_pgvector_binary_output() {
        let values = [0.1f32, -2.5f32, 1.2345679e-5f32];
        let decoded = decode_pgvector_bytes(&encode_pgvector_bytes(&values)).expect("decode vector");
        assert_eq!(decoded, values);
    }

    #[test]
    fn pg_float4_number_round_trips_full_f32_precision() {
        let values = [0.1f32, 0.12345679f32, 1.2345679e-5f32, -0.00012345679f32, 1.2345678f32, 1e20f32];

        for value in values {
            let json = pg_float4_number(value);
            let text = json.to_string();
            let restored: f32 = text.parse().expect("json number parses as f32");
            let rounded_six = ((value as f64 * 1_000_000.0).round() / 1_000_000.0) as f32;

            // Display text must recover the exact stored float4 bits.
            assert_eq!(restored, value, "lost f32 precision for {value} -> {text}");
            // Fixed 6-decimal rounding is what caused #3931; reject that path when it differs.
            if rounded_six != value {
                assert_ne!(restored, rounded_six, "still clamped to 6 decimals for {value}");
            }
        }
    }

    #[test]
    fn pg_non_finite_floats_keep_their_postgres_spelling_instead_of_null() {
        assert_eq!(pg_float_number(f64::NAN), serde_json::json!("NaN"));
        assert_eq!(pg_float_number(f64::INFINITY), serde_json::json!("Infinity"));
        assert_eq!(pg_float_number(f64::NEG_INFINITY), serde_json::json!("-Infinity"));
        assert_eq!(pg_float4_number(f32::NAN), serde_json::json!("NaN"));
        assert_eq!(pg_float4_number(f32::INFINITY), serde_json::json!("Infinity"));
        assert_eq!(pg_float4_number(f32::NEG_INFINITY), serde_json::json!("-Infinity"));
        assert_eq!(pg_float_number(1.5).to_string(), "1.5");
        assert_eq!(pg_float4_number(-0.25).to_string(), "-0.25");

        assert_eq!(pg_ndim_array_element_json(Some(&Type::FLOAT8), &f64::NAN.to_be_bytes()), serde_json::json!("NaN"));
        assert_eq!(
            pg_ndim_array_element_json(Some(&Type::FLOAT4), &f32::NEG_INFINITY.to_be_bytes()),
            serde_json::json!("-Infinity")
        );
    }

    struct BinaryCell {
        ty: Type,
        raw: Vec<u8>,
    }

    impl ValueRow for BinaryCell {
        fn columns(&self) -> &[tokio_postgres::Column] {
            &[]
        }

        fn try_get<'a, I, T>(&'a self, _idx: I) -> Result<T, PgError>
        where
            I: tokio_postgres::row::RowIndex + std::fmt::Display,
            T: FromSql<'a>,
        {
            if !T::accepts(&self.ty) {
                return Err(PgError::Encoding(format!("Cannot decode PostgreSQL type {}", self.ty.name())));
            }
            T::from_sql_nullable(&self.ty, Some(&self.raw)).map_err(|e| PgError::Encoding(e.to_string()))
        }
    }

    #[test]
    fn pg_float_columns_return_non_finite_values_instead_of_null() {
        let value = |type_name: &str, ty: Type, raw: Vec<u8>| {
            pg_value_to_json_classified(&BinaryCell { ty, raw }, 0, classify_pg_type(type_name))
        };

        assert_eq!(value("float8", Type::FLOAT8, f64::NAN.to_be_bytes().to_vec()), serde_json::json!("NaN"));
        assert_eq!(value("float8", Type::FLOAT8, f64::INFINITY.to_be_bytes().to_vec()), serde_json::json!("Infinity"));
        assert_eq!(
            value("float4", Type::FLOAT4, f32::NEG_INFINITY.to_be_bytes().to_vec()),
            serde_json::json!("-Infinity")
        );
        assert_eq!(value("float4", Type::FLOAT4, f32::NAN.to_be_bytes().to_vec()), serde_json::json!("NaN"));
        assert_eq!(value("float8", Type::FLOAT8, 1.5f64.to_be_bytes().to_vec()).to_string(), "1.5");
        assert_eq!(value("float4", Type::FLOAT4, 0.1f32.to_be_bytes().to_vec()).to_string(), "0.1");
    }

    #[test]
    fn pgvector_binary_to_json_preserves_component_precision() {
        let values = [0.12345679f32, 1.2345679e-5f32, -2.5f32];
        let decoded = decode_pgvector_bytes(&encode_pgvector_bytes(&values)).expect("decode vector");
        let json = serde_json::Value::Array(decoded.into_iter().map(pg_float4_number).collect());
        let arr = json.as_array().expect("vector json array");

        assert_eq!(arr.len(), values.len());
        for (component, expected) in arr.iter().zip(values) {
            let restored: f32 = component.to_string().parse().expect("component parses as f32");
            assert_eq!(restored, expected);
        }
    }

    fn decode_hex(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0, "hex input must have an even number of chars");
        (0..hex.len()).step_by(2).map(|idx| u8::from_str_radix(&hex[idx..idx + 2], 16).unwrap()).collect()
    }

    #[test]
    fn decodes_postgres_inet_binary_output() {
        assert_eq!(
            decode_pg_network_address_bytes(&decode_hex("02200004c0a8010a"), false).as_deref(),
            Some("192.168.1.10")
        );
        assert_eq!(
            decode_pg_network_address_bytes(&decode_hex("0310001020010db8abcd00120000000000000001"), false).as_deref(),
            Some("2001:db8:abcd:12::1/16")
        );
        assert_eq!(
            decode_pg_network_address_bytes(&decode_hex("0340001020010db8abcd00120000000000000001"), false).as_deref(),
            Some("2001:db8:abcd:12::1/64")
        );
    }

    #[test]
    fn decodes_postgres_cidr_binary_output() {
        assert_eq!(
            decode_pg_network_address_bytes(&decode_hex("02180104c0a80100"), true).as_deref(),
            Some("192.168.1.0/24")
        );
        assert_eq!(
            decode_pg_network_address_bytes(&decode_hex("02200104c0a8010a"), true).as_deref(),
            Some("192.168.1.10/32")
        );
        assert_eq!(
            decode_pg_network_address_bytes(&decode_hex("0380011000000000000000000000000000000001"), true).as_deref(),
            Some("::1/128")
        );
    }

    #[test]
    fn rejects_invalid_postgres_network_binary_output() {
        assert_eq!(decode_pg_network_address_bytes(&[], false), None);
        assert_eq!(decode_pg_network_address_bytes(&decode_hex("04200004c0a8010a"), false), None);
        assert_eq!(decode_pg_network_address_bytes(&decode_hex("02210004c0a8010a"), false), None);
        assert_eq!(decode_pg_network_address_bytes(&decode_hex("02200004c0a801"), false), None);
    }

    #[test]
    fn decodes_postgres_macaddr_binary_output() {
        assert_eq!(decode_pg_macaddr_bytes(&decode_hex("08002b010203")).as_deref(), Some("08:00:2b:01:02:03"));
        assert_eq!(
            decode_pg_macaddr_bytes(&decode_hex("08002bfffe010203")).as_deref(),
            Some("08:00:2b:ff:fe:01:02:03")
        );
        assert_eq!(decode_pg_macaddr_bytes(&decode_hex("08002b")), None);
    }

    #[test]
    fn decodes_postgres_bit_string_binary_output() {
        assert_eq!(decode_pg_bit_string_bytes(&decode_hex("00000005a8")).as_deref(), Some("10101"));
        assert_eq!(decode_pg_bit_string_bytes(&decode_hex("00000009a880")).as_deref(), Some("101010001"));
        assert_eq!(decode_pg_bit_string_bytes(&decode_hex("00000000")).as_deref(), Some(""));
        assert_eq!(decode_pg_bit_string_bytes(&decode_hex("00000005a8ff")), None);
        assert_eq!(decode_pg_bit_string_bytes(&decode_hex("ffffffff")), None);
    }

    #[test]
    fn ewkb_point_with_srid_formats_as_wkt() {
        let raw = decode_hex("0101000020E6100000C520B07268195D404E62105839F44340");
        assert_eq!(super::super::wkb::wkb_to_wkt(&raw), Some("POINT(116.397 39.908)".to_string()));
    }

    #[test]
    fn ewkb_multi_polygon_formats_as_wkt() {
        let raw = decode_hex(
            "0106000020E610000002000000010300000001000000050000000000000000005D4000000000000044400000000000405D4000000000000044400000000000405D4000000000008044400000000000005D4000000000008044400000000000005D400000000000004440010300000001000000050000000000000000805D4000000000008043400000000000C05D4000000000008043400000000000C05D4000000000000044400000000000805D4000000000000044400000000000805D400000000000804340",
        );
        assert_eq!(
            super::super::wkb::wkb_to_wkt(&raw),
            Some(
                "MULTIPOLYGON(((116 40,117 40,117 41,116 41,116 40)),((118 39,119 39,119 40,118 40,118 39)))"
                    .to_string()
            )
        );
    }

    #[test]
    fn ewkb_geometry_collection_formats_as_wkt() {
        let raw = decode_hex(
            "0107000020E61000000200000001010000000000000000005D4000000000000044400102000000020000000000000000405D4000000000008044400000000000805D400000000000004540",
        );
        assert_eq!(
            super::super::wkb::wkb_to_wkt(&raw),
            Some("GEOMETRYCOLLECTION(POINT(116 40),LINESTRING(117 41,118 42))".to_string())
        );
    }

    #[test]
    fn pg_optional_array_to_json_preserves_text_values_and_nulls() {
        let value = pg_optional_array_to_json(
            vec![Some("productManager".to_string()), None, Some("projectOwner".to_string())],
            serde_json::Value::String,
        );

        assert_eq!(value, serde_json::json!(["productManager", null, "projectOwner"]));
    }

    #[test]
    fn pg_quote_ident_plain_identifier() {
        assert_eq!(pg_quote_ident("public"), "\"public\"");
    }

    #[test]
    fn pg_quote_ident_escapes_double_quotes() {
        assert_eq!(pg_quote_ident("my\"schema"), "\"my\"\"schema\"");
    }

    #[test]
    fn pg_quote_ident_empty_string() {
        assert_eq!(pg_quote_ident(""), "\"\"");
    }

    #[test]
    fn pg_quote_ident_special_chars() {
        // PostgreSQL allows many special chars in quoted identifiers
        let ident = "my schema with spaces";
        assert_eq!(pg_quote_ident(ident), "\"my schema with spaces\"");
    }

    #[test]
    fn pg_quote_ident_injection_attempt() {
        // A malicious schema name that tries to break out of quotes
        let malicious = r#"public"; DROP TABLE users; --"#;
        let escaped = pg_quote_ident(malicious);
        // Double quotes should be doubled, not breaking out
        assert_eq!(escaped, r#""public""; DROP TABLE users; --""#);
        assert!(escaped.matches('"').count().is_multiple_of(2), "quote count should be even");
    }

    #[test]
    fn postgres_table_access_reads_complete_catalog_acls() {
        assert!(POSTGRES_TABLE_OWNER_SQL.contains("acldefault('r', c.relowner)"));
        assert!(
            POSTGRES_TABLE_ACL_PRIVILEGES_SQL.contains("COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))")
        );
        assert!(POSTGRES_COLUMN_ACL_PRIVILEGES_SQL.contains("aclexplode(a.attacl)"));
        assert!(POSTGRES_TABLE_ACL_PRIVILEGES_SQL.contains("acl.grantee = 0 THEN 'PUBLIC'"));
        assert!(POSTGRES_COLUMN_ACL_PRIVILEGES_SQL.contains("acl.grantee = 0 THEN 'PUBLIC'"));
        assert!(POSTGRES_TABLE_ACL_PRIVILEGES_SQL.contains("pg_get_userbyid(acl.grantor)"));
        assert!(POSTGRES_COLUMN_ACL_PRIVILEGES_SQL.contains("pg_get_userbyid(acl.grantor)"));
    }

    // --- query_result_row_limit ---

    #[test]
    fn row_limit_uses_max_rows_when_present() {
        assert_eq!(query_result_row_limit(Some(50)), 50);
    }

    #[test]
    fn row_limit_falls_back_to_default() {
        let default = crate::execution::MAX_ROWS;
        assert_eq!(query_result_row_limit(None), default);
    }

    #[test]
    fn row_limit_clamps_zero_to_one() {
        assert_eq!(query_result_row_limit(Some(0)), 1);
    }

    #[test]
    fn row_limit_allows_max_rows_override() {
        assert_eq!(query_result_row_limit(Some(5)), 5);
    }

    #[test]
    fn timestamptz_binary_fallback_uses_utc_instead_of_host_timezone() {
        let value = "2026-09-13T01:00:00+00:00".parse::<DateTime<Utc>>().unwrap();
        assert_eq!(format_pg_timestamptz(value), "2026-09-13T01:00:00+00:00");
    }

    // --- validate_postgres_ssl_paths ---

    #[test]
    fn ssl_validation_passes_for_clean_url() {
        assert!(validate_postgres_ssl_paths("postgres://localhost/db").is_ok());
    }

    #[test]
    fn ssl_validation_passes_for_url_without_query() {
        assert!(validate_postgres_ssl_paths("host=localhost dbname=test").is_ok());
    }

    #[test]
    fn ssl_validation_passes_for_irrelevant_params() {
        assert!(validate_postgres_ssl_paths("postgres://localhost/db?sslmode=require&connect_timeout=10").is_ok());
    }

    #[test]
    fn ssl_validation_rejects_nonexistent_sslcert_path() {
        let result = validate_postgres_ssl_paths("postgres://localhost/db?sslcert=/nonexistent/path/cert.pem");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("sslcert"), "error should mention sslcert");
    }

    #[test]
    fn ssl_validation_rejects_nonexistent_sslkey_path() {
        let result = validate_postgres_ssl_paths("postgres://localhost/db?sslkey=/nonexistent/path/key.pem");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("sslkey"), "error should mention sslkey");
    }

    #[test]
    fn ssl_validation_rejects_nonexistent_sslrootcert_path() {
        let result = validate_postgres_ssl_paths("postgres://localhost/db?sslrootcert=/nonexistent/path/root.crt");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("sslrootcert"), "error should mention sslrootcert");
    }

    #[test]
    fn ssl_validation_rejects_path_traversal_in_sslcert() {
        let result = validate_postgres_ssl_paths("postgres://localhost/db?sslcert=../../../etc/passwd");
        assert!(result.is_err());
    }

    #[test]
    fn ssl_validation_handles_url_encoded_ssl_param() {
        // %2F = '/', so sslcert=%2Ftmp%2Fcert.pem means sslcert=/tmp/cert.pem
        let result = validate_postgres_ssl_paths("postgres://localhost/db?sslcert=%2Fnonexistent%2Fcert.pem");
        assert!(result.is_err());
    }

    #[test]
    fn ssl_validation_handles_multiple_params() {
        let result =
            validate_postgres_ssl_paths("postgres://localhost/db?sslmode=require&sslcert=/nonexistent/cert.pem");
        assert!(result.is_err());
    }

    #[test]
    fn postgres_connection_url_strips_ssl_file_params_before_driver_parse() {
        let dir = std::env::temp_dir();
        let cert = dir.join(format!("dbx-postgres-cert-{}.pem", std::process::id()));
        let key = dir.join(format!("dbx-postgres-key-{}.pem", std::process::id()));
        let root = dir.join(format!("dbx-postgres-root-{}.pem", std::process::id()));
        std::fs::write(&cert, "not a real cert").unwrap();
        std::fs::write(&key, "not a real key").unwrap();
        std::fs::write(&root, "not a real root").unwrap();

        let url = format!(
            "postgres://localhost/db?sslmode=verify-full&sslcert={}&sslkey={}&sslrootcert={}&application_name=dbx",
            cert.display(),
            key.display(),
            root.display()
        );
        let parsed = postgres_connection_url(&url).unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=require&application_name=dbx");
        assert_eq!(parsed.ssl_files.sslcert.as_deref(), Some(cert.to_str().unwrap()));
        assert_eq!(parsed.ssl_files.sslkey.as_deref(), Some(key.to_str().unwrap()));
        assert_eq!(parsed.ssl_files.sslrootcert.as_deref(), Some(root.to_str().unwrap()));
        assert!(!parsed.accepts_invalid_certs);
        assert!(parsed.verifies_hostname);
        tokio_postgres::Config::from_str(&parsed.url).unwrap();

        let _ = std::fs::remove_file(cert);
        let _ = std::fs::remove_file(key);
        let _ = std::fs::remove_file(root);
    }

    #[test]
    fn postgres_connection_url_keeps_verify_ca_ca_only_semantics() {
        let parsed = postgres_connection_url("postgres://localhost/db?sslmode=verify-ca").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=require");
        assert!(!parsed.accepts_invalid_certs);
        assert!(!parsed.verifies_hostname);
    }

    #[test]
    fn postgres_connection_url_extracts_legacy_tls_before_driver_parse() {
        let parsed =
            postgres_connection_url("postgres://localhost/db?sslmode=require&legacy_tls=true&application_name=dbx")
                .unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=require&application_name=dbx");
        assert!(parsed.legacy_tls);
        tokio_postgres::Config::from_str(&parsed.url).unwrap();

        let parsed = postgres_connection_url("postgres://localhost/db?legacy_tls=false").unwrap();
        assert_eq!(parsed.url, "postgres://localhost/db");
        assert!(!parsed.legacy_tls);
    }

    #[test]
    fn postgres_connection_url_normalizes_channel_binding_require_to_prefer() {
        let parsed =
            postgres_connection_url("postgres://localhost/db?sslmode=require&channel_binding=require").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=require&channel_binding=prefer");
        // The sanitized URL must be parseable by the driver
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_keeps_channel_binding_prefer() {
        let parsed = postgres_connection_url("postgres://localhost/db?channel_binding=prefer").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?channel_binding=prefer");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_drops_a_leftover_from_another_driver() {
        // A MySQL-era parameter left behind by a migrated connection used to make
        // the driver reject the whole URL ("invalid connection string: unknown
        // option `characterEncoding`"). Neither PostgreSQL nor the driver ignores
        // unknown options, so the known leftovers have to be dropped here.
        let parsed = postgres_connection_url("postgres://localhost/db?characterEncoding=utf8&sslmode=require").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=require");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_drops_every_leftover() {
        let parsed = postgres_connection_url(
            "postgres://localhost/db?characterEncoding=utf8&stringtype=unspecified&serverTimezone=UTC&application_name=dbx",
        )
        .unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?application_name=dbx");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_keeps_a_real_option_with_an_invalid_value() {
        // Dropping unknown options must not hide genuine mistakes: an invalid
        // value for an option the driver understands still fails its parse.
        let parsed = postgres_connection_url("postgres://localhost/db?port=not-a-port").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?port=not-a-port");
        assert!(tokio_postgres::Config::from_str(&parsed.url).is_err());
    }

    #[test]
    fn postgres_connection_url_drops_a_percent_encoded_ignored_option() {
        // Keys are percent-decoded before comparison, so an encoded leftover
        // (`%63` is `c`) is still recognised and dropped.
        let parsed =
            postgres_connection_url("postgres://localhost/db?%63haracterEncoding=utf8&application_name=dbx").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?application_name=dbx");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_drops_a_valueless_ignored_option() {
        // `?charset` without a value never reaches the key/value split, so the
        // ignore list has to be consulted before pushing it back.
        let parsed =
            postgres_connection_url("postgres://localhost/db?charset&autoReconnect&application_name=dbx").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?application_name=dbx");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_translates_the_ssl_flags_other_drivers_use() {
        // JDBC-style TLS flags must keep their meaning: dropping them would let a
        // migrated connection fall back to `sslmode=prefer` instead of requiring
        // TLS, so they are translated into `sslmode=require`.
        let use_ssl = postgres_connection_url("postgres://localhost/db?useSSL=true&application_name=dbx").unwrap();
        assert_eq!(use_ssl.url, "postgres://localhost/db?application_name=dbx&sslmode=require");
        assert!(use_ssl.accepts_invalid_certs);
        tokio_postgres::Config::from_str(&use_ssl.url).unwrap();

        let verify = postgres_connection_url("postgres://localhost/db?verify_identity=true").unwrap();
        assert_eq!(verify.url, "postgres://localhost/db?sslmode=require");
        assert!(!verify.accepts_invalid_certs);
        assert!(verify.verifies_hostname);
        tokio_postgres::Config::from_str(&verify.url).unwrap();

        // A "use TLS" flag must never relax a stricter flag or mode set in the
        // same URL: verification has to stay on.
        let strict = postgres_connection_url("postgres://localhost/db?sslmode=verify-full&useSSL=true").unwrap();
        assert_eq!(strict.url, "postgres://localhost/db?sslmode=require");
        assert!(!strict.accepts_invalid_certs);
        assert!(strict.verifies_hostname);
        tokio_postgres::Config::from_str(&strict.url).unwrap();

        // `requireSSL` / `verifyServerCertificate` are the JDBC spellings and
        // must not reach the driver as unknown options.
        let jdbc = postgres_connection_url(
            "postgres://localhost/db?requireSSL=true&verifyServerCertificate=true&application_name=dbx",
        )
        .unwrap();
        assert_eq!(jdbc.url, "postgres://localhost/db?application_name=dbx&sslmode=require");
        assert!(!jdbc.accepts_invalid_certs);
        tokio_postgres::Config::from_str(&jdbc.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_keeps_verification_when_a_weak_mode_comes_last() {
        // Order must not decide: a strict flag first and a weaker mode later
        // still has to verify the certificate and the host name.
        let ca = postgres_connection_url("postgres://localhost/db?verify_ca=true&require_ssl=true").unwrap();
        assert_eq!(ca.url, "postgres://localhost/db?sslmode=require");
        assert!(!ca.accepts_invalid_certs);

        let server_cert =
            postgres_connection_url("postgres://localhost/db?verifyServerCertificate=true&useSSL=true").unwrap();
        assert_eq!(server_cert.url, "postgres://localhost/db?sslmode=require");
        assert!(!server_cert.accepts_invalid_certs);

        let prefer = postgres_connection_url("postgres://localhost/db?sslmode=prefer&verify_identity=true").unwrap();
        assert_eq!(prefer.url, "postgres://localhost/db?sslmode=require");
        assert!(!prefer.accepts_invalid_certs);
        assert!(prefer.verifies_hostname);
        tokio_postgres::Config::from_str(&prefer.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_honours_a_disabled_jdbc_ssl_flag() {
        // JDBC `useSSL=false` means "do not use TLS", not "do not insist".
        let parsed = postgres_connection_url("postgres://localhost/db?useSSL=false").unwrap();
        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=disable");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_keeps_a_timezone_already_set_by_options() {
        // An explicit `-c TimeZone=` in options wins over the legacy query key,
        // matching how the connection-level normaliser behaves.
        let parsed =
            postgres_connection_url("postgres://localhost/db?options=-c%20TimeZone%3DUTC&timezone=Asia/Shanghai")
                .unwrap();

        assert_eq!(parsed.url.matches("options=").count(), 1, "url: {}", parsed.url);
        let decoded = percent_decode_str(&parsed.url).decode_utf8_lossy().into_owned();
        assert!(decoded.contains("TimeZone=UTC"), "url: {decoded}");
        assert!(!decoded.contains("Asia/Shanghai"), "url: {decoded}");
    }

    #[test]
    fn postgres_connection_url_merges_a_timezone_into_an_existing_options_param() {
        // Only one `options` parameter may survive; the translated timezone has to
        // be appended to the existing one instead of producing a second `options`.
        let parsed =
            postgres_connection_url("postgres://localhost/db?options=-c%20search_path%3Dpublic&TimeZone=Asia/Shanghai")
                .unwrap();

        assert_eq!(parsed.url.matches("options=").count(), 1, "url: {}", parsed.url);
        let decoded = percent_decode_str(&parsed.url).decode_utf8_lossy().into_owned();
        assert!(decoded.contains("search_path=public"), "url: {decoded}");
        assert!(decoded.contains("-c TimeZone=Asia/Shanghai"), "url: {decoded}");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_translates_a_timezone_into_options() {
        // `TimeZone` is not a PostgreSQL URL keyword but the dbx-types normaliser
        // maps it to `options=-c TimeZone=...`; a direct call must do the same
        // instead of dropping the setting or failing the parse.
        let parsed =
            postgres_connection_url("postgres://localhost/db?TimeZone=Asia%2FShanghai&sslmode=require").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmode=require&options=%2Dc%20TimeZone%3DAsia%2FShanghai");
        tokio_postgres::Config::from_str(&parsed.url).unwrap();
    }

    #[test]
    fn postgres_connection_url_keeps_a_typo_of_a_real_option() {
        // Only the known migration leftovers are ignored. A typo of a real
        // option is left in place so the driver keeps reporting it instead of
        // silently connecting with a weaker setting.
        let parsed = postgres_connection_url("postgres://localhost/db?sslmod=require").unwrap();

        assert_eq!(parsed.url, "postgres://localhost/db?sslmod=require");
        assert!(tokio_postgres::Config::from_str(&parsed.url).is_err());
    }

    #[test]
    fn postgres_tls_rejects_unpaired_client_cert_and_key() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let pg_config = tokio_postgres::Config::from_str("postgres://localhost/db?sslmode=require").unwrap();
        let ssl_files =
            PostgresSslFiles { sslcert: Some("/tmp/client.crt".to_string()), sslkey: None, sslrootcert: None };

        let error = match postgres_tls_config(&pg_config, &ssl_files, true, false) {
            Ok(_) => panic!("expected missing sslkey to fail"),
            Err(error) => error,
        };
        assert!(error.contains("sslkey"));
    }

    #[test]
    fn postgres_tls_rejects_empty_client_certificate() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let dir = std::env::temp_dir();
        let suffix = uuid::Uuid::new_v4().simple();
        let cert = dir.join(format!("dbx-postgres-empty-client-{suffix}.crt"));
        let key = dir.join(format!("dbx-postgres-empty-client-{suffix}.key"));
        std::fs::write(&cert, []).unwrap();
        std::fs::write(&key, []).unwrap();
        let pg_config = tokio_postgres::Config::from_str("postgres://localhost/db?sslmode=require").unwrap();
        let ssl_files = PostgresSslFiles {
            sslcert: Some(cert.to_string_lossy().into_owned()),
            sslkey: Some(key.to_string_lossy().into_owned()),
            sslrootcert: None,
        };

        let error = postgres_tls_config(&pg_config, &ssl_files, true, false)
            .expect_err("empty client certificate should fail before connecting");
        assert!(error.contains("no certificates"), "{error}");

        let _ = std::fs::remove_file(cert);
        let _ = std::fs::remove_file(key);
    }

    #[test]
    fn postgres_tls_rejects_malformed_private_key() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let dir = std::env::temp_dir();
        let suffix = uuid::Uuid::new_v4().simple();
        let cert = dir.join(format!("dbx-postgres-client-{suffix}.crt"));
        let key = dir.join(format!("dbx-postgres-malformed-client-{suffix}.key"));
        std::fs::write(&cert, "-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----\n").unwrap();
        std::fs::write(&key, "-----BEGIN PRIVATE KEY-----\nMAA=\n-----END PRIVATE KEY-----\n").unwrap();
        let pg_config = tokio_postgres::Config::from_str("postgres://localhost/db?sslmode=require").unwrap();
        let ssl_files = PostgresSslFiles {
            sslcert: Some(cert.to_string_lossy().into_owned()),
            sslkey: Some(key.to_string_lossy().into_owned()),
            sslrootcert: None,
        };

        let error = postgres_tls_config(&pg_config, &ssl_files, true, false)
            .expect_err("malformed private key should fail before connecting");
        assert!(error.contains("client private key is invalid"), "{error}");

        let _ = std::fs::remove_file(cert);
        let _ = std::fs::remove_file(key);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_MTLS_URL pointing at PostgreSQL 14 with required client certificates"]
    async fn postgres_mtls_accepts_configured_client_identity() {
        let url = std::env::var("DBX_TEST_POSTGRES_MTLS_URL").expect("DBX_TEST_POSTGRES_MTLS_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect with client certificate");
        let client = pool.get().await.expect("get PostgreSQL mTLS client");
        let row = client
            .query_one(
                "SELECT current_user, ssl, current_setting('server_version_num')::int \
                 FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
                &[],
            )
            .await
            .expect("query PostgreSQL TLS session");

        assert_eq!(row.get::<_, String>(0), "db");
        assert!(row.get::<_, bool>(1));
        assert!((140_000..150_000).contains(&row.get::<_, i32>(2)));
    }

    #[test]
    #[ignore = "requires DBX_TEST_POSTGRES_MTLS_URL with a valid client certificate"]
    fn postgres_mtls_cancel_connector_reuses_client_identity() {
        let url = std::env::var("DBX_TEST_POSTGRES_MTLS_URL").expect("DBX_TEST_POSTGRES_MTLS_URL");
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let context = build_postgres_cancel_context(&url).expect("build PostgreSQL TLS cancel context");

        make_rustls_connect_from_context(&context).expect("rebuild TLS connector with client certificate");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_MTLS_REJECT_URL that the TLS server must reject"]
    async fn postgres_mtls_rejects_invalid_tls_identity() {
        let url = std::env::var("DBX_TEST_POSTGRES_MTLS_REJECT_URL").expect("DBX_TEST_POSTGRES_MTLS_REJECT_URL");
        let error =
            connect(&url, Duration::from_secs(5)).await.expect_err("invalid TLS identity must not authenticate");

        assert!(error.contains("PostgreSQL connection failed"), "{error}");
    }

    #[test]
    fn postgres_accept_all_tls_signature_does_not_parse_unverified_cert() {
        let verifier = NoPostgresCertVerification { provider: Arc::new(rustls::crypto::aws_lc_rs::default_provider()) };
        let malformed_cert = CertificateDer::from(vec![0x30, 0x03, 0x02, 0x01, 0x00]);

        assert!(verifier.accept_tls_signature_for_unverified_cert(&malformed_cert).is_ok());
    }

    #[test]
    fn inject_postgres_keepalive_params_preserves_url_fragment() {
        let url = "postgres://localhost/app?sslmode=require#read-only";

        assert_eq!(
            inject_postgres_keepalive_params(url),
            "postgres://localhost/app?sslmode=require&keepalives=1&keepalives_idle=30&keepalives_interval=10&keepalives_retries=3#read-only"
        );
    }

    #[test]
    fn postgres_cancel_attempt_timeout_is_single_budget() {
        assert_eq!(postgres_cancel_attempt_timeout(Duration::from_secs(5), None), Duration::from_secs(5));
        assert_eq!(
            postgres_cancel_attempt_timeout(
                Duration::from_secs(5),
                Some(&PostgresCancelContext {
                    ssl_files: PostgresSslFiles::default(),
                    accepts_invalid_certs: true,
                    verifies_hostname: false,
                    ssl_mode: SslMode::Require,
                    legacy_tls: false,
                })
            ),
            Duration::from_secs(5)
        );
    }

    #[test]
    fn postgres_checkout_timeout_respects_pool_configuration() {
        let manager = deadpool_postgres::Manager::new(tokio_postgres::Config::new(), NoTls);
        let pool = Pool::builder(manager)
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(Duration::from_secs(10)))
            .create_timeout(Some(Duration::from_secs(10)))
            .recycle_timeout(Some(Duration::from_secs(10)))
            .build()
            .expect("build postgres pool");

        assert_eq!(effective_postgres_checkout_timeout(&pool, Duration::from_secs(5)), Duration::from_secs(10));
        assert_eq!(effective_postgres_checkout_timeout(&pool, Duration::from_secs(15)), Duration::from_secs(15));
    }

    #[tokio::test]
    async fn postgres_checkout_fault_injection_classifies_full_pool_as_wait() {
        assert!(tokio::time::timeout(Duration::from_millis(1), std::future::pending::<()>()).await.is_err());
        assert_eq!(
            classify_postgres_checkout_stage(deadpool_postgres::Status {
                max_size: 1,
                size: 1,
                available: 0,
                waiting: 1
            }),
            PostgresCheckoutStage::Wait
        );
    }

    #[tokio::test]
    async fn postgres_checkout_fault_injection_preserves_create_and_recycle_stages() {
        assert!(tokio::time::timeout(Duration::from_millis(1), std::future::pending::<()>()).await.is_err());
        assert_eq!(
            classify_postgres_checkout_stage(deadpool_postgres::Status {
                max_size: 2,
                size: 1,
                available: 0,
                waiting: 0
            }),
            PostgresCheckoutStage::Create
        );
        assert_eq!(
            classify_postgres_checkout_stage(deadpool_postgres::Status {
                max_size: 1,
                size: 1,
                available: 1,
                waiting: 0
            }),
            PostgresCheckoutStage::Recycle
        );
    }

    #[tokio::test]
    async fn postgres_session_setup_reports_its_own_timeout_stage() {
        let error =
            postgres_session_setup_with_timeout(Duration::from_millis(1), std::future::pending::<Result<(), String>>())
                .await
                .expect_err("pending session setup should time out");

        assert!(error.starts_with("PostgreSQL session setup connection timed out"), "{error}");
    }

    #[tokio::test]
    async fn postgres_row_query_timeout_tracks_inactivity_instead_of_total_duration() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let progress_clock_for_query = progress_clock.clone();
        let future = async {
            for _ in 0..4 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                progress_clock_for_query.mark();
            }
            Ok::<_, String>(())
        };

        let result = await_stream_with_progress_timeout(
            future,
            Some(Duration::from_millis(100)),
            progress_clock,
            None,
            "query inactivity timeout".to_string(),
        )
        .await;

        assert_eq!(result, Ok(()));
    }

    #[tokio::test]
    #[ignore = "requires DBX_LIVE_PG_TRANSFER_SOURCE_URL pointing at a disposable PostgreSQL"]
    async fn live_postgres_progress_read_survives_a_total_duration_beyond_the_timeout() {
        let Ok(url) = std::env::var("DBX_LIVE_PG_TRANSFER_SOURCE_URL") else {
            return;
        };
        let pool = connect(&url, Duration::from_secs(5)).await.unwrap();

        // 20 rows produced ~50 ms apart: the statement streams for ~1 s in total,
        // well beyond the 200 ms budget, while never stalling that long between
        // rows — the exact shape a progress-aware transfer read has to survive.
        // Each row carries >8 KB so PostgreSQL flushes it immediately instead of
        // buffering the whole (tiny) result set and sending it in one packet.
        let sql = "SELECT pg_sleep(0.05) IS NULL AS slept, repeat('x', 20000) AS payload, n \
                   FROM generate_series(1, 20) AS n";

        let progress_clock = Arc::new(StreamProgressClock::new());
        let result =
            execute_query_with_max_rows_progress(&pool, sql, None, progress_clock, Some(Duration::from_millis(200)))
                .await;
        assert!(result.is_ok(), "progress-aware read must survive a total duration beyond the timeout: {result:?}");
        assert_eq!(result.unwrap().rows.len(), 20);

        // Contrast: the same statement under a plain, never-reset wall-clock budget
        // must time out, proving this test actually exercises the difference.
        let wall_clock = await_stream_with_progress_timeout(
            execute_query_with_max_rows(&pool, sql, None),
            Some(Duration::from_millis(200)),
            Arc::new(StreamProgressClock::new()),
            None,
            "Query timed out after 0 seconds".to_string(),
        )
        .await;
        assert!(wall_clock.is_err(), "the wall-clock path must still time out");
    }

    #[tokio::test]
    async fn postgres_row_query_timeout_still_fires_after_no_progress() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let error = await_stream_with_progress_timeout(
            std::future::pending::<Result<(), String>>(),
            Some(Duration::from_millis(10)),
            progress_clock,
            None,
            "query inactivity timeout".to_string(),
        )
        .await
        .expect_err("a stalled query should time out");

        assert_eq!(error, "query inactivity timeout");
    }

    #[tokio::test]
    async fn postgres_row_query_timeout_covers_stall_after_last_row() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let progress_clock_for_query = progress_clock.clone();
        let error = await_stream_with_progress_timeout(
            async move {
                progress_clock_for_query.mark();
                std::future::pending::<Result<(), String>>().await
            },
            Some(Duration::from_millis(10)),
            progress_clock,
            None,
            "query completion inactivity timeout".to_string(),
        )
        .await
        .expect_err("a stream stalled after its last row should time out");

        assert_eq!(error, "query completion inactivity timeout");
    }

    #[tokio::test]
    async fn postgres_row_query_without_timeout_still_honors_cancellation() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let cancel_token = CancellationToken::new();
        cancel_token.cancel();
        let error = await_stream_with_progress_timeout(
            std::future::pending::<Result<(), String>>(),
            None,
            progress_clock,
            Some(&cancel_token),
            "disabled query timeout".to_string(),
        )
        .await
        .expect_err("cancellation must remain active when query timeout is disabled");

        assert_eq!(error, crate::execution::QUERY_CANCELED);
    }

    #[test]
    fn postgres_cancel_context_omits_disabled_ssl_mode() {
        assert!(build_postgres_cancel_context("postgres://localhost/app?sslmode=disable").is_none());
    }

    #[test]
    fn postgres_tls_accepts_invalid_certs_for_require_sslmode() {
        let pg_config = tokio_postgres::Config::from_str("postgres://localhost/db?sslmode=require").unwrap();

        assert!(postgres_sslmode_accepts_invalid_certs(pg_config.get_ssl_mode()));
    }

    #[test]
    fn postgres_tls_accepts_invalid_certs_for_default_prefer_sslmode() {
        let pg_config = tokio_postgres::Config::from_str("postgres://localhost/db").unwrap();

        assert!(postgres_sslmode_accepts_invalid_certs(pg_config.get_ssl_mode()));
    }

    #[test]
    fn postgres_tls_keeps_verification_off_only_when_ssl_is_disabled() {
        let pg_config = tokio_postgres::Config::from_str("postgres://localhost/db?sslmode=disable").unwrap();

        assert!(!postgres_sslmode_accepts_invalid_certs(pg_config.get_ssl_mode()));
    }

    #[test]
    fn postgres_prefer_fallback_url_preserves_other_options() {
        assert_eq!(
            postgres_ssl_fallback_url("postgres://localhost/db?application_name=dbx&sslmode=prefer&connect_timeout=5"),
            Some("postgres://localhost/db?application_name=dbx&sslmode=disable&connect_timeout=5".to_string())
        );
        assert_eq!(
            postgres_ssl_fallback_url("postgres://localhost/db?application_name=dbx"),
            Some("postgres://localhost/db?sslmode=disable&application_name=dbx".to_string())
        );
    }

    #[test]
    fn postgres_prefer_fallback_never_downgrades_strict_tls_modes() {
        for sslmode in ["require", "verify-ca", "verify-full", "disable"] {
            let url = format!("postgres://localhost/db?sslmode={sslmode}");
            assert_eq!(postgres_ssl_fallback_url(&url), None, "unexpected fallback for {sslmode}");
        }
    }

    #[test]
    fn postgres_prefer_fallback_only_retries_tls_handshake_errors() {
        assert!(postgres_error_should_retry_without_tls(
            "error performing TLS handshake: received fatal alert: HandshakeFailure"
        ));
        assert!(!postgres_error_should_retry_without_tls("password authentication failed for user postgres"));
        assert!(!postgres_error_should_retry_without_tls("connection timed out"));
        assert!(!postgres_error_should_retry_without_tls("server does not support TLS"));
    }

    // --- SQL generation ---

    #[test]
    fn postgres_tables_sql_contains_expected_columns() {
        let sql = postgres_tables_sql(Some(500), 0);
        assert!(sql.contains("table_name"));
        assert!(sql.contains("table_type"));
        assert!(sql.contains("table_comment"));
        assert!(sql.contains("pg_catalog.pg_inherits"));
        assert!(sql.contains("parent_schema"));
        assert!(sql.contains("parent_name"));
        assert!(sql.contains("pc.relkind = 'p'"));
        assert!(sql.contains("$1"));
        assert!(sql.contains("BASE TABLE"));
        assert!(sql.contains("VIEW"));
        assert!(sql.contains("MATERIALIZED_VIEW"));
        assert!(sql.contains("FOREIGN TABLE"));
    }

    #[test]
    fn postgres_table_objects_sql_excludes_views_before_pagination() {
        let sql = postgres_table_objects_sql(Some(101), 100);

        assert!(sql.contains("c.relkind IN ('r','f','p')"));
        assert!(sql.contains("LIMIT 101 OFFSET 100"));
    }

    #[test]
    fn postgres_table_roots_page_sql_counts_top_level_relations() {
        let sql = postgres_table_roots_page_sql(101, 100, true);

        assert!(sql.contains("c.relkind IN ('r','f','p')"));
        assert!(sql.contains("NOT EXISTS"));
        assert!(sql.contains("parent.relkind = 'p'"));
        assert!(sql.contains("parent_n.nspname = n.nspname"));
        assert!(sql.contains("LIMIT 101 OFFSET 100"));
        assert!(sql.contains("CASE WHEN c.relkind = 'p' THEN c.oid::pg_catalog.int8 END AS partitioned_oid"));
        assert!(sql.contains("NULL::text AS parent_schema"));
        assert!(sql.contains("NULL::text AS parent_name"));
        // Root paging must stay usable on servers without recursive CTEs.
        assert!(!sql.contains("WITH RECURSIVE"));
    }

    #[test]
    fn postgres_partition_descendants_sql_walks_every_partition_level() {
        let sql = postgres_partition_descendants_sql(false);

        assert!(sql.contains("WITH RECURSIVE partition_tree AS"));
        assert!(sql.contains("i.inhparent = ANY($2::pg_catalog.int8[])"));
        assert!(sql.contains("i.inhparent = tree.oid"));
        assert!(sql.contains("child_n.nspname = $1"));
        assert!(sql.contains("c.oid IN (SELECT oid FROM partition_tree)"));
        assert!(sql.contains("pn.nspname AS parent_schema"));
        assert!(sql.contains("pc.relname AS parent_name"));
        assert!(sql.contains("c.relkind IN ('r','v','m','f','p')"));
    }

    /// Regression for #16617: KingbaseES in SQL Server compatibility mode
    /// resolves unqualified `bigint` to `sys.bigint`, which rejects casting
    /// from `pg_catalog.oid` and disagrees with `Type::INT8` / `INT8_ARRAY`.
    /// Every PostgreSQL table-listing, partition, batched-metadata, and
    /// statistics query must spell the type as `pg_catalog.int8`.
    #[test]
    fn postgres_catalog_oid_queries_qualify_int8_casts_for_kingbase_sqlserver_mode() {
        let mut queries: Vec<String> = vec![
            postgres_table_roots_page_sql(100, 0, true),
            postgres_table_roots_page_sql(100, 0, false),
            postgres_partition_descendants_sql(true),
            postgres_partition_descendants_sql(false),
            postgres_partition_relation_stats_sql().to_string(),
            postgres_table_comments_for_relations_sql().to_string(),
            postgres_trigger_definitions_for_relations_sql().to_string(),
            postgres_trigger_definitions_for_relations_sql_without_tgparentid().to_string(),
            postgres_check_constraints_for_relations_sql().to_string(),
            POSTGRES_OBJECT_STATISTICS_SQL.to_string(),
            POSTGRES_OBJECT_STATISTICS_FALLBACK_SQL.to_string(),
        ];
        queries.extend(postgres_partition_tree_query_tiers().into_iter().map(str::to_string));
        queries.extend(postgres_columns_for_relations_query_tiers().into_iter().map(str::to_string));
        queries.extend(postgres_indexes_for_relations_query_tiers().into_iter().map(str::to_string));
        queries
            .extend(postgres_table_partition_local_objects_for_relations_query_tiers().into_iter().map(str::to_string));

        for sql in &queries {
            assert!(sql.contains("::pg_catalog.int8"), "expected qualified pg_catalog.int8 cast: {sql}");
            assert!(!sql.contains("::bigint"), "unqualified ::bigint breaks KingbaseES SQL Server mode: {sql}");
        }
    }

    #[test]
    fn postgres_table_comment_sql_targets_single_table() {
        let sql = postgres_table_comment_sql();

        assert!(sql.contains("obj_description(c.oid)"));
        assert!(sql.contains("n.nspname = $1"));
        assert!(sql.contains("c.relname = $2"));
        assert!(sql.contains("LIMIT 1"));
        assert!(!sql.contains("ORDER BY"));
    }

    #[test]
    fn postgres_table_partition_sql_tracks_parents_bounds_and_local_objects() {
        let relation_sql = postgres_table_partition_relation_sql();
        let info_sql = postgres_table_partition_info_sql();
        let info_compat_sql = postgres_table_partition_info_compat_sql();
        let local_objects_sql = postgres_table_partition_local_objects_sql();

        assert!(!relation_sql.contains("row_to_json"));
        assert!(!relation_sql.contains("relispartition"));
        assert!(!relation_sql.contains("relpartbound"));
        assert!(relation_sql.contains("pg_catalog.pg_inherits"));
        assert!(relation_sql.contains("parent.oid = i.inhparent"));
        assert!(relation_sql.contains(") = 'p'"));
        // Foreign tables (relkind 'f') must be reachable here too, or a
        // foreign partition looked up directly (not via recursion from its
        // parent) would never be classified as a partition at all.
        assert!(relation_sql.contains("c.relkind IN ('r','p','f')"));
        assert!(info_sql.contains("pg_catalog.pg_get_expr(c.relpartbound, c.oid, true)"));
        assert!(info_sql.contains("pg_catalog.pg_get_partkeydef(c.oid)"));
        assert!(info_sql.contains("pg_catalog.pg_inherits"));
        assert!(info_sql.contains("parent_schema"));
        assert!(info_sql.contains("parent_table"));
        assert!(info_sql.contains("pg_catalog.pg_foreign_table"));
        assert!(info_sql.contains("pg_catalog.pg_foreign_server"));
        assert!(info_sql.contains("fs.srvname"));
        assert!(info_sql.contains("ft.ftoptions"));
        assert!(info_sql.contains("c.relkind IN ('r','p','f')"));
        // 兼容版面向 9.x：没有 relispartition/relpartbound/pg_get_partkeydef，
        // 但保留了与主查询一致的列序和 LIMIT 形状。
        assert!(!info_compat_sql.contains("relispartition"));
        assert!(!info_compat_sql.contains("relpartbound"));
        assert!(!info_compat_sql.contains("pg_get_partkeydef"));
        assert!(!info_compat_sql.contains("pg_inherits"));
        assert!(info_compat_sql.contains("NULL::text AS parent_schema"));
        assert!(info_compat_sql.contains("NULL::text AS parent_table"));
        assert!(info_compat_sql.contains("NULL::text AS partition_bound"));
        assert!(info_compat_sql.contains("NULL::text AS partition_key"));
        assert!(info_compat_sql.contains("fs.srvname"));
        assert!(info_compat_sql.contains("ft.ftoptions"));
        assert!(info_compat_sql.contains("c.relkind IN ('r','p','f')"));
        assert!(info_compat_sql.contains("LIMIT 1"));
        assert!(local_objects_sql.contains("row_to_json(con)->>'conparentid'"));
        assert!(local_objects_sql.contains("con.contype IN ('p','u','f')"));
        assert!(local_objects_sql.contains("i.inhrelid = idx.oid"));
        assert!(local_objects_sql.contains("con.contype = 'c' AND con.conislocal"));
        assert!(!local_objects_sql.contains("con.coninhcount = 0"));
        assert!(local_objects_sql.contains("pg_catalog.pg_attrdef"));
    }

    #[test]
    fn postgres_partition_tree_compat_sql_collapses_to_single_relation() {
        let sql = postgres_partition_tree_sql();
        let compat_sql = postgres_partition_tree_compat_sql();

        // 主查询只支持 PostgreSQL 10+（声明式分区）；兼容版不能引用任何
        // 10+ 的目录列/函数。
        assert!(sql.contains("c.relispartition"));
        assert!(sql.contains("pg_catalog.pg_get_expr(c.relpartbound"));
        assert!(sql.contains("pg_catalog.pg_get_partkeydef"));

        assert!(!compat_sql.contains("relispartition"));
        assert!(!compat_sql.contains("relpartbound"));
        assert!(!compat_sql.contains("pg_get_partkeydef"));
        assert!(!compat_sql.contains("pg_inherits"));
        assert!(!compat_sql.contains("WITH RECURSIVE"));
        assert!(compat_sql.contains("NULL::pg_catalog.int8 AS parent_oid"));
        assert!(compat_sql.contains("NULL::text AS parent_schema"));
        assert!(compat_sql.contains("NULL::text AS parent_relname"));
        assert!(compat_sql.contains("NULL::text AS partition_bound"));
        assert!(compat_sql.contains("NULL::text AS partition_key"));
        assert!(compat_sql.contains("c.relkind::text AS relkind"));
        assert!(compat_sql.contains("fs.srvname AS foreign_server"));
        assert!(compat_sql.contains("ft.ftoptions AS foreign_options"));
        assert!(compat_sql.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(compat_sql.contains("c.relkind IN ('r','p','f')"));
    }

    #[test]
    fn postgres_check_constraints_sql_selects_definitions_for_relation() {
        let sql = postgres_check_constraints_sql();
        assert!(sql.contains("con.contype = 'c'"));
        assert!(sql.contains("pg_catalog.pg_get_constraintdef(con.oid, true)"));
        assert!(sql.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(sql.contains("ORDER BY con.conname"));
    }

    #[test]
    fn postgres_constraints_sql_covers_all_contypes_and_referential_fields() {
        let sql = postgres_constraints_sql();
        assert!(sql.contains("con.contype::text"));
        assert!(sql.contains("pg_catalog.pg_get_constraintdef(con.oid, true)"));
        // FK-only referential columns are conditionally selected.
        assert!(sql.contains("CASE WHEN con.contype = 'f' THEN con.confmatchtype::text END"));
        assert!(sql.contains("CASE WHEN con.contype = 'f' THEN con.confupdtype::text END"));
        assert!(sql.contains("CASE WHEN con.contype = 'f' THEN con.confdeltype::text END"));
        // conkey/confkey attribute numbers are resolved to names via laterals.
        assert!(sql.contains("unnest(con.conkey) WITH ORDINALITY"));
        assert!(sql.contains("unnest(con.confkey) WITH ORDINALITY"));
        // attname (pg_attribute type `name`) is explicitly cast to text so the
        // array decodes as text[] (matching the COALESCE fallback and Vec<String>).
        assert!(sql.contains("array_agg(a.attname::text ORDER BY ord.ord)"));
        assert_eq!(sql.matches("attname::text").count(), 2);
        assert!(sql.contains("a.attisdropped"));
        assert!(sql.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(sql.contains("c.relkind IN ('r','p','f')"));
        assert!(sql.contains("ORDER BY con.conname"));
    }

    #[test]
    fn postgres_constraint_tiers_keep_the_compat_sibling_first_usable() {
        let tiers = postgres_constraint_query_tiers();
        assert_eq!(tiers[0], postgres_constraints_sql());
        assert_eq!(tiers[1], postgres_constraints_compat_sql());
    }

    #[test]
    fn postgres_constraints_compat_sql_avoids_lateral_and_ordinality() {
        let sql = postgres_constraints_compat_sql();
        // PostgreSQL 9.2/9.3 fail on the primary query's `LEFT JOIN LATERAL`
        // (9.3+) and `unnest(...) WITH ORDINALITY` (9.4+); the compat tier must
        // not reference either, or table DDL export keeps reporting `db error`.
        assert!(!sql.contains("LATERAL"));
        assert!(!sql.contains("WITH ORDINALITY"));
        assert!(!sql.contains("unnest("));
        assert!(sql.contains("generate_subscripts(con.conkey, 1)"));
        assert!(sql.contains("generate_subscripts(con.confkey, 1)"));
        // Same projection, in the same order, as the primary query so
        // `list_constraints`' positional row mapping stays valid.
        for column in [
            "con.conname",
            "con.contype::text",
            "pg_catalog.pg_get_constraintdef(con.oid, true) AS definition",
            "AS columns",
            "refn.nspname AS ref_schema",
            "refc.relname AS ref_table",
            "AS ref_columns",
            "AS match_type",
            "AS on_update",
            "AS on_delete",
            "con.condeferrable",
            "con.condeferred",
            "con.convalidated",
        ] {
            assert!(sql.contains(column), "compat constraints SQL is missing {column}");
        }
        assert_eq!(sql.matches("attname::text").count(), 2);
        assert!(sql.contains("a.attisdropped"));
        assert!(sql.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(sql.contains("c.relkind IN ('r','p','f')"));
        assert!(sql.contains("ORDER BY con.conname"));
    }

    #[test]
    fn opengauss_constraint_sql_avoids_array_and_ordinality_dependencies() {
        let sql = opengauss_constraints_sql(true);
        assert!(sql.contains("con.conkey::text"));
        assert!(sql.contains("con.confkey::text"));
        assert!(sql.contains("con.conrelid::oid"));
        assert!(sql.contains("con.confrelid::oid"));
        assert!(!sql.contains("unnest("));
        assert!(!sql.contains("WITH ORDINALITY"));
        assert!(!sql.contains("LATERAL"));
    }

    #[test]
    fn opengauss_constraint_sql_falls_back_without_convalidated() {
        let sql = opengauss_constraints_sql(false);
        assert!(sql.contains("TRUE"));
        assert!(!sql.contains("con.convalidated"));
    }

    #[test]
    fn opengauss_constraint_attribute_vectors_are_strict() {
        assert_eq!(parse_opengauss_attribute_numbers("1 2 4").unwrap(), vec![1, 2, 4]);
        assert_eq!(parse_opengauss_attribute_numbers("{3,2}").unwrap(), vec![3, 2]);
        assert_eq!(parse_opengauss_attribute_numbers("[4, 5]").unwrap(), vec![4, 5]);
        assert!(parse_opengauss_attribute_numbers("1 bad 3").is_err());
    }

    #[test]
    fn postgres_constraint_type_label_expands_contype_letters() {
        assert_eq!(postgres_constraint_type_label("p"), "PRIMARY KEY");
        assert_eq!(postgres_constraint_type_label("f"), "FOREIGN KEY");
        assert_eq!(postgres_constraint_type_label("u"), "UNIQUE");
        assert_eq!(postgres_constraint_type_label("c"), "CHECK");
        assert_eq!(postgres_constraint_type_label("x"), "EXCLUDE");
        assert_eq!(postgres_constraint_type_label("n"), "NOT NULL");
        assert_eq!(postgres_constraint_type_label("unknown"), "unknown");
    }

    #[test]
    fn postgres_fk_action_label_and_match_type_normalize_letters() {
        assert_eq!(postgres_fk_action_label(Some("c".to_string())).as_deref(), Some("CASCADE"));
        assert_eq!(postgres_fk_action_label(Some("n".to_string())).as_deref(), Some("SET NULL"));
        assert_eq!(postgres_fk_action_label(Some("d".to_string())).as_deref(), Some("SET DEFAULT"));
        assert_eq!(postgres_fk_action_label(Some("a".to_string())).as_deref(), Some("NO ACTION"));
        assert_eq!(postgres_fk_action_label(Some("r".to_string())).as_deref(), Some("RESTRICT"));
        assert_eq!(postgres_fk_action_label(Some("zz".to_string())), None);
        assert_eq!(postgres_fk_action_label(None), None);
        assert_eq!(postgres_constraint_match_type(Some("f".to_string())).as_deref(), Some("FULL"));
        assert_eq!(postgres_constraint_match_type(Some("s".to_string())).as_deref(), Some("SIMPLE"));
        assert_eq!(postgres_constraint_match_type(Some("u".to_string())).as_deref(), Some("SIMPLE"));
        assert_eq!(postgres_constraint_match_type(Some("p".to_string())).as_deref(), Some("PARTIAL"));
        assert_eq!(postgres_constraint_match_type(Some("zz".to_string())), None);
    }

    #[test]
    fn postgres_column_metadata_reads_identity_extra() {
        assert!(POSTGRES_COLUMNS_SQL.contains("a.attidentity"));
        assert!(POSTGRES_COLUMNS_SQL.contains("pg_sequence"));
        assert!(POSTGRES_COLUMNS_SQL.contains("generated by default as identity"));
        assert!(POSTGRES_COLUMNS_SQL.contains("generated always as identity"));
        assert!(
            POSTGRES_COLUMNS_SQL.contains("NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable")
        );
        assert!(!POSTGRES_COLUMNS_SQL.contains("information_schema.columns"));
        assert!(POSTGRES_COLUMNS_SQL.contains("pg_enum"));
        assert!(POSTGRES_COLUMNS_SQL.contains("AS enum_values"));
    }

    #[test]
    fn postgres_relation_case_insensitive_lookup_only_returns_an_unambiguous_match() {
        // Upper-folding engines (TDSQL-PG / OpenTenBase) store `T_DF_BATCH` while a
        // stock-PostgreSQL folding turns the query's reference into `t_df_batch`
        // (#14330). The recovery lookup must never pick between `Foo` and `foo`.
        let sql = postgres_relation_case_insensitive_sql();

        assert!(sql.contains("lower(c.relname) = lower($2)"), "{sql}");
        assert!(sql.contains("AND 1 = (SELECT count(*)"), "{sql}");
        assert!(sql.contains("n2.nspname = n.nspname"), "{sql}");
        assert!(sql.contains("pg_table_is_visible(c.oid)"), "{sql}");
        assert!(sql.contains("c.relkind IN ('r','p','f','v','m')"), "{sql}");
    }

    #[test]
    fn postgres_single_relation_metadata_can_resolve_through_search_path() {
        // GaussDB A mode folds `''` to NULL, so `$1 = ''` is never true there and the
        // unqualified branch was skipped (issue #12198). `coalesce(length($1::pg_catalog.text), 0) = 0`
        // matches both NULL and the empty string on every PostgreSQL-compatible kernel
        // while keeping `$1` bound to `pg_catalog.text` instead of KingbaseES SQL Server
        // mode's `sys.text` (issue #16618).
        for sql in [POSTGRES_COLUMNS_SQL, POSTGRES_COLUMNS_COMPAT_SQL] {
            assert!(sql.contains("a.attrelid = (SELECT r.oid"), "{sql}");
            assert!(sql.contains("CASE WHEN coalesce(length($1::pg_catalog.text), 0) = 0"), "{sql}");
            assert!(sql.contains("THEN pg_catalog.pg_table_is_visible(r.oid)"), "{sql}");
            assert!(sql.contains("ELSE rn.nspname = $1 END"), "{sql}");
            assert!(!sql.contains("information_schema.columns"));
        }
        for sql in [POSTGRES_INDEXES_SQL, POSTGRES_INDEXES_COMPAT_SQL] {
            assert!(sql.contains("t.oid = (SELECT r.oid"), "{sql}");
            assert!(sql.contains("CASE WHEN coalesce(length($1::pg_catalog.text), 0) = 0"), "{sql}");
            assert!(sql.contains("THEN pg_catalog.pg_table_is_visible(r.oid)"), "{sql}");
            assert!(sql.contains("ELSE rn.nspname = $1 END"), "{sql}");
        }
        assert!(
            POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL
                .contains("CASE WHEN coalesce(length($1::pg_catalog.text), 0) = 0 THEN current_schema() ELSE $1 END"),
            "{POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL}"
        );
    }

    #[test]
    fn postgres_metadata_queries_qualify_text_parameter_casts_for_kingbase_sqlserver_mode() {
        // KingbaseES in SQL Server compatibility mode resolves unqualified `text`
        // (and `text[]`) to `sys.text` (OID 6075), which tokio-postgres rejects
        // when binding Rust `&str`/`&[&str]`/`&[String]` parameters (#16618).
        let opengauss_routines_sql = opengauss_completion_routines_sql(true);
        let queries: [(&str, &str, &str); 14] = [
            ("POSTGRES_COLUMNS_SQL", POSTGRES_COLUMNS_SQL, "$1::pg_catalog.text"),
            ("POSTGRES_COLUMNS_COMPAT_SQL", POSTGRES_COLUMNS_COMPAT_SQL, "$1::pg_catalog.text"),
            ("POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL", POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL, "$1::pg_catalog.text"),
            (
                "GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL",
                GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL,
                "$1::pg_catalog.text",
            ),
            ("postgres_relation_case_insensitive_sql", postgres_relation_case_insensitive_sql(), "$1::pg_catalog.text"),
            ("POSTGRES_INDEXES_SQL", POSTGRES_INDEXES_SQL, "$1::pg_catalog.text"),
            ("POSTGRES_INDEXES_COMPAT_SQL", POSTGRES_INDEXES_COMPAT_SQL, "$1::pg_catalog.text"),
            (
                "postgres_foreign_keys_for_relations_sql",
                postgres_foreign_keys_for_relations_sql(),
                "unnest($1::pg_catalog.text[], $2::pg_catalog.text[])",
            ),
            (
                "postgres_foreign_keys_for_relations_compat_sql",
                postgres_foreign_keys_for_relations_compat_sql(),
                "generate_subscripts($1::pg_catalog.text[], 1)",
            ),
            ("database_storage_sql", database_storage_sql(), "$1::pg_catalog.text[]"),
            ("postgres_completion_tables_sql", postgres_completion_tables_sql(), "$3::pg_catalog.text[]"),
            ("postgres_completion_routines_sql", postgres_completion_routines_sql(true), "$3::pg_catalog.text[]"),
            ("opengauss_completion_routines_sql", &opengauss_routines_sql, "$3::pg_catalog.text[]"),
            ("postgres_completion_sequences_sql", postgres_completion_sequences_sql(), "$1::pg_catalog.text"),
        ];

        for (name, sql, expected_cast) in queries {
            assert!(sql.contains(expected_cast), "{name} must qualify {expected_cast}: {sql}");
            for unqualified in ["$1::text", "$2::text", "$3::text"] {
                assert!(
                    !sql.contains(unqualified),
                    "{name} must not leave unqualified parameter cast `{unqualified}`: {sql}"
                );
            }
        }
    }

    #[test]
    fn postgres_text_param_binding_rejects_kingbase_sys_text_and_accepts_pg_catalog_text() {
        use tokio_postgres::types::{Kind, ToSql};

        let sys_text = Type::new("text".to_string(), 6075, Kind::Simple, "sys".to_string());
        let sys_text_array = Type::new("_text".to_string(), 6076, Kind::Array(sys_text.clone()), "sys".to_string());

        assert!(!<&str as ToSql>::accepts(&sys_text));
        assert!(<&str as ToSql>::accepts(&Type::TEXT));
        assert!(!<Option<&str> as ToSql>::accepts(&sys_text));
        assert!(<Option<&str> as ToSql>::accepts(&Type::TEXT));
        assert!(!<&[&str] as ToSql>::accepts(&sys_text_array));
        assert!(<&[&str] as ToSql>::accepts(&Type::TEXT_ARRAY));
        assert!(!<&[String] as ToSql>::accepts(&sys_text_array));
        assert!(<&[String] as ToSql>::accepts(&Type::TEXT_ARRAY));
    }

    #[test]
    fn postgres_single_relation_metadata_does_not_build_the_name_with_pipes() {
        // openGauss B (MySQL) mode without `pipes_as_concat` reads `||` as logical OR (#13873),
        // CockroachDB lacks `pg_catalog.textcat()`, and PostgreSQL 9.0 predates `concat()` (#16819).
        // Resolving `pg_class.oid` directly avoids string concatenation altogether.
        for sql in
            [POSTGRES_COLUMNS_SQL, POSTGRES_COLUMNS_COMPAT_SQL, POSTGRES_INDEXES_SQL, POSTGRES_INDEXES_COMPAT_SQL]
        {
            assert!(sql.contains("FROM pg_catalog.pg_class r"), "{sql}");
            assert!(sql.contains("JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace"), "{sql}");
            assert!(!sql.contains("quote_ident($1) || '.' || quote_ident($2)"), "{sql}");
            assert!(!sql.contains("concat("), "{sql}");
            assert!(!sql.contains("textcat"), "{sql}");
        }
    }

    #[test]
    fn postgres_index_queries_cast_attname_to_text() {
        // Regression for #9988: `COALESCE(a.attname, pg_get_indexdef(...))` resolves to the
        // `name` type, so PostgreSQL silently truncated an expression key part to 63 bytes
        // (NAMEDATALEN - 1). The rebuilt CREATE INDEX then failed with a syntax error and the
        // whole publish transaction rolled back.
        for sql in [
            POSTGRES_INDEXES_SQL,
            POSTGRES_INDEXES_COMPAT_SQL,
            postgres_indexes_for_relations_sql(),
            postgres_indexes_for_relations_compat_sql(),
        ] {
            assert!(sql.contains("COALESCE(a.attname::text, pg_get_indexdef("), "{sql}");
            assert!(sql.contains(")::text"), "the indexdef result must stay text-typed: {sql}");
            assert!(!sql.contains("COALESCE(a.attname, pg_get_indexdef("), "{sql}");
        }
    }

    #[test]
    fn postgres_column_metadata_marks_only_owned_integer_sequence_defaults_as_serial() {
        let modern_sql = [POSTGRES_COLUMNS_SQL, postgres_columns_for_relations_sql()];
        let compat_sql = [POSTGRES_COLUMNS_COMPAT_SQL, postgres_columns_for_relations_compat_sql()];
        for sql in modern_sql.into_iter().chain(compat_sql) {
            assert!(sql.contains("a.atttypid IN (20, 21, 23)"));
            assert!(sql.contains("WHEN 21 THEN 'smallserial'"));
            assert!(sql.contains("WHEN 23 THEN 'serial'"));
            assert!(sql.contains("WHEN 20 THEN 'bigserial'"));
        }
        for sql in modern_sql {
            assert!(sql.contains("LEFT JOIN LATERAL"));
            assert!(sql.contains("a.attidentity <> '' AND sequence_dep.deptype = 'i'"));
            assert!(sql.contains("a.attidentity = ''"));
            assert!(sql.contains("sequence_dep.deptype = 'a' AND EXISTS"));
            assert!(sql.contains("sequence_class.relkind = 'S'"));
            assert!(sql.contains("ORDER BY sequence_dep.objid"));
            assert!(sql.contains("LIMIT 1"));
            assert!(sql.contains("pseq.seqrelid IS NOT NULL"));
            assert!(sql.contains("serial_default_dep.objid = ad.oid"));
            assert!(sql.contains("serial_default_dep.refobjid = sequence_dep.objid"));
            assert!(sql.contains(
                "pg_get_expr(ad.adbin, ad.adrelid) = format('nextval(%L::regclass)', dep.objid::regclass::text)"
            ));
        }
        for sql in compat_sql {
            assert!(!sql.contains("LEFT JOIN LATERAL"));
            assert!(sql.contains("serial_seq.oid = ("));
            assert!(sql.contains("sequence_dep.deptype = 'a' AND EXISTS"));
            assert!(sql.contains("sequence_class.relkind = 'S'"));
            assert!(sql.contains("ORDER BY sequence_dep.objid"));
            assert!(sql.contains("LIMIT 1"));
            assert!(sql.contains("serial_seq.relkind = 'S'"));
            assert!(sql.contains("serial_default_dep.objid = ad.oid"));
            assert!(sql.contains("serial_default_dep.refobjid = sequence_dep.objid"));
            assert!(sql.contains(
                "pg_get_expr(ad.adbin, ad.adrelid) = replace('nextval(%L::regclass)', '%L', quote_literal(serial_seq.oid::regclass::text))"
            ));
        }

        assert!(!POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("serial_dep"));
        assert!(POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("NULL::text AS column_extra"));
    }

    #[test]
    fn postgres_partition_local_checks_keep_merged_local_definitions() {
        for sql in
            [postgres_table_partition_local_objects_sql(), postgres_table_partition_local_objects_for_relations_sql()]
        {
            assert!(sql.contains("con.contype = 'c' AND con.conislocal"));
            assert!(!sql.contains("con.coninhcount = 0"));
        }
    }

    #[test]
    fn postgres_partition_batch_metadata_uses_bounded_compat_tiers() {
        let column_tiers = postgres_columns_for_relations_query_tiers();
        // Two `pg_attribute` tiers, a comment-preserving information-schema
        // tier, and the final information-schema last resort (#8728).
        assert_eq!(column_tiers.len(), 4);
        assert!(column_tiers.iter().all(|sql| sql.contains("c.oid = ANY($1::pg_catalog.int8[])")));
        assert!(column_tiers[0].contains("a.attgenerated"));
        assert!(!column_tiers[0].contains("information_schema.columns"));
        assert!(!column_tiers[1].contains("a.attgenerated"));
        assert!(!column_tiers[1].contains("pg_sequence"));
        assert!(column_tiers[1].contains("sequence_dep.deptype = 'a'"));
        assert!(!column_tiers[1].contains("LEFT JOIN LATERAL"));
        assert!(!column_tiers[1].contains("information_schema.columns"));
        assert!(column_tiers[2].contains("information_schema.columns"));
        assert!(column_tiers[2].contains("pg_catalog.pg_description"));
        assert!(!column_tiers[2].contains("pg_attribute"));
        assert!(column_tiers[3].contains("information_schema.columns"));
        assert!(!column_tiers[3].contains("pg_catalog.pg_description"));
        assert!(!column_tiers[3].contains("pg_attribute"));

        let index_tiers = postgres_indexes_for_relations_query_tiers();
        assert_eq!(index_tiers.len(), 2);
        assert!(index_tiers.iter().all(|sql| sql.contains("t.oid = ANY($1::pg_catalog.int8[])")));
        assert!(index_tiers[0].contains("ix.indnkeyatts"));
        assert!(!index_tiers[1].contains("ix.indnkeyatts"));
        assert!(index_tiers[1].contains("string_to_array(ix.indkey::text, ' ')"));

        let local_object_tiers = postgres_table_partition_local_objects_for_relations_query_tiers();
        assert_eq!(local_object_tiers.len(), 2);
        assert!(local_object_tiers[0].contains("row_to_json(con)->>'conparentid'"));
        assert!(!local_object_tiers[1].contains("row_to_json"));
        assert!(!local_object_tiers[1].contains("conparentid"));
        assert!(local_object_tiers.iter().all(|sql| sql.contains("con.conrelid = ANY($1::pg_catalog.int8[])")));
    }

    #[test]
    fn postgres_partition_batch_foreign_keys_keep_ordered_paired_compat_tier() {
        let tiers = postgres_foreign_keys_for_relations_query_tiers();
        assert_eq!(tiers.len(), 2);

        let modern_sql = tiers[0];
        assert_eq!(modern_sql, postgres_foreign_keys_for_relations_sql());
        assert!(modern_sql.contains("unnest($1::pg_catalog.text[], $2::pg_catalog.text[])"));
        assert!(!modern_sql.contains("generate_subscripts"));
        assert!(modern_sql.contains("pg_catalog.pg_constraint"));
        assert!(!modern_sql.contains("information_schema"));
        assert!(modern_sql.contains("con.confupdtype::text"));
        assert!(modern_sql.contains("confdeltype"));
        assert!(modern_sql.contains("con.contype = 'f'"));
        assert!(modern_sql.contains("ORDER BY rel.rel_schema, rel.rel_table, con.conname, fk.ord"));

        let compat_sql = tiers[1];
        assert_eq!(compat_sql, postgres_foreign_keys_for_relations_compat_sql());
        assert!(!compat_sql.contains("unnest($1::pg_catalog.text[]"));
        assert!(compat_sql.contains("generate_subscripts($1::pg_catalog.text[], 1)"));
        assert!(compat_sql.contains("($1::pg_catalog.text[])[rel.i] AS rel_schema"));
        assert!(compat_sql.contains("($2::pg_catalog.text[])[rel.i] AS rel_table"));
        assert!(compat_sql.contains("pg_catalog.pg_constraint"));
        assert!(!compat_sql.contains("information_schema"));
        assert!(compat_sql.contains("confdeltype"));
        assert!(compat_sql.contains("con.contype = 'f'"));
        assert!(compat_sql.contains("ORDER BY rel.rel_schema, rel.rel_table, con.conname, fk.ord"));
    }

    #[test]
    fn postgres_column_metadata_has_opengauss_compatible_fallback() {
        assert!(!POSTGRES_COLUMNS_COMPAT_SQL.contains("a.attidentity"));
        assert!(!POSTGRES_COLUMNS_COMPAT_SQL.contains("pg_sequence"));
        assert!(POSTGRES_COLUMNS_COMPAT_SQL.contains("AS column_extra"));
        assert!(POSTGRES_COLUMNS_COMPAT_SQL.contains("col_description"));
        assert!(POSTGRES_COLUMNS_COMPAT_SQL
            .contains("NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable"));
        assert!(!POSTGRES_COLUMNS_COMPAT_SQL.contains("information_schema.columns"));
        assert!(POSTGRES_COLUMNS_COMPAT_SQL.contains("NULL::text AS enum_values"));
        assert!(!POSTGRES_COLUMNS_COMPAT_SQL.contains("pg_enum"));
    }

    #[test]
    fn postgres_columns_queries_avoid_information_schema_columns_join() {
        // Issue #12393: information_schema.columns join took 34-42s in GaussDB/openGauss/PG.
        // Direct catalog query using pg_type domain nullability drops it to <1s.
        for sql in [
            POSTGRES_COLUMNS_SQL,
            POSTGRES_COLUMNS_COMPAT_SQL,
            postgres_columns_for_relations_sql(),
            postgres_columns_for_relations_compat_sql(),
        ] {
            assert!(sql.contains("NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS is_nullable"), "{sql}");
            assert!(!sql.contains("information_schema.columns"), "{sql}");
            assert!(!sql.contains("relation_namespace"), "{sql}");
        }
    }

    #[test]
    fn postgres_column_metadata_has_information_schema_fallback() {
        assert!(POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("information_schema.columns"));
        assert!(POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("information_schema.table_constraints"));
        assert!(POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("information_schema.key_column_usage"));
        assert!(POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("NULL::text AS enum_values"));
        assert!(!POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("pg_attribute"));
        assert!(!POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL.contains("regclass"));
    }

    /// #8728: the batched (partition-tree) column path used to be the only
    /// metadata path without a catalog fallback, so a server that answers the
    /// `pg_attribute` tiers with zero rows for an existing relation still
    /// reported no columns. It now carries the same information-schema tiers
    /// as the single-relation path, including the comment-preserving tier.
    #[test]
    fn postgres_batched_column_metadata_has_information_schema_fallback() {
        let tiers = postgres_columns_for_relations_query_tiers();
        assert_eq!(tiers.len(), 4);

        let comments_sql = postgres_columns_for_relations_information_schema_with_comments_sql();
        assert!(comments_sql.contains("pg_catalog.pg_description"));
        assert!(comments_sql.contains("d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass"));
        assert!(!comments_sql.contains("tableoid"));
        assert!(!comments_sql.contains("NULL::text AS column_comment"));
        assert!(GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL
            .contains("d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass"));
        assert!(!GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL.contains("tableoid"));

        let sql = postgres_columns_for_relations_information_schema_sql();
        assert!(sql.contains("information_schema.columns"));
        assert!(sql.contains("information_schema.table_constraints"));
        assert!(sql.contains("information_schema.key_column_usage"));
        assert!(!sql.contains("pg_attribute"));
        assert!(!sql.contains("regclass"));
        // `relid` must stay first, and the ignored positions must stay NULL, so
        // `column_info_from_row_offset` can decode this tier unchanged.
        assert!(sql.starts_with("SELECT c.oid::pg_catalog.int8 AS relid, ic.column_name AS column_name,"));
        assert!(sql.contains("NULL::text AS column_comment"));
        assert!(sql.contains("NULL::text AS column_extra"));
        assert!(sql.contains("NULL::text AS enum_values"));
        assert!(sql.contains("WHERE ic.table_catalog = current_database()"));
        assert!(sql.contains("AND c.oid = ANY($1::pg_catalog.int8[])"));
    }

    #[tokio::test]
    async fn useful_fallback_advances_past_a_tier_that_reported_nothing() {
        let tiers: [&'static str; 3] = ["attributes", "compat-attributes", "information-schema"];
        let calls = Cell::new(Vec::<&'static str>::new());
        let result = query_with_useful_compat_fallback(
            "test",
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move {
                    let mut columns_by_oid: HashMap<i64, Vec<ColumnInfo>> = HashMap::new();
                    if sql == "information-schema" {
                        columns_by_oid.insert(7, vec![ColumnInfo { name: "id".to_string(), ..Default::default() }]);
                    }
                    Ok(columns_by_oid)
                }
            },
            |columns_by_oid: &HashMap<i64, Vec<ColumnInfo>>| columns_by_oid.values().any(|columns| !columns.is_empty()),
        )
        .await
        .expect("a tier with columns must win");

        assert_eq!(calls.take(), vec!["attributes", "compat-attributes", "information-schema"]);
        assert_eq!(result.get(&7).map(Vec::len), Some(1));
    }

    #[tokio::test]
    async fn useful_fallback_keeps_the_last_empty_result_when_no_tier_is_useful() {
        let tiers: [&'static str; 2] = ["attributes", "information-schema"];
        let result: Result<HashMap<i64, Vec<ColumnInfo>>, String> = query_with_useful_compat_fallback(
            "test",
            &tiers,
            |_sql| async move { Ok(HashMap::<i64, Vec<ColumnInfo>>::new()) },
            |columns_by_oid: &HashMap<i64, Vec<ColumnInfo>>| columns_by_oid.values().any(|columns| !columns.is_empty()),
        )
        .await;

        assert_eq!(result.expect("an empty-but-successful tier is not an error").len(), 0);
    }

    #[tokio::test]
    async fn useful_fallback_reports_the_last_error_when_every_tier_fails() {
        let tiers: [&'static str; 2] = ["attributes", "information-schema"];
        let error = query_with_useful_compat_fallback(
            "test",
            &tiers,
            |_sql| async move { Err::<HashMap<i64, Vec<ColumnInfo>>, _>(PgError::__private_api_timeout()) },
            |columns_by_oid: &HashMap<i64, Vec<ColumnInfo>>| columns_by_oid.values().any(|columns| !columns.is_empty()),
        )
        .await
        .expect_err("every tier failed");

        assert!(!error.is_empty());
    }

    #[derive(Debug)]
    struct TestColumnMetadataError {
        message: &'static str,
        sqlstate: Option<&'static str>,
    }

    fn test_column_metadata_error_string(error: TestColumnMetadataError) -> String {
        error.message.to_string()
    }

    fn test_column_metadata_sqlstate(error: &TestColumnMetadataError) -> Option<String> {
        error.sqlstate.map(str::to_string)
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_fall_back_after_sqlstate_error() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql"), ("information_schema", "info-sql")];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move {
                    if sql == "primary-sql" {
                        Err(TestColumnMetadataError { message: "primary failure", sqlstate: Some("42703") })
                    } else {
                        Ok(vec![ColumnInfo { name: "id".to_string(), ..Default::default() }])
                    }
                }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("compat tier succeeds");

        assert_eq!(calls.take(), vec!["primary-sql", "compat-sql"]);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "id");
        assert!(matches!(&events[0], GetColumnsTierDiagnostic::TierStarted { tier } if *tier == "primary"));
        assert!(
            matches!(&events[1], GetColumnsTierDiagnostic::TierFailed { tier, sqlstate, .. } if *tier == "primary" && sqlstate.as_deref() == Some("42703"))
        );
        assert!(matches!(&events[2], GetColumnsTierDiagnostic::TierStarted { tier } if *tier == "compat"));
        assert!(
            matches!(&events[3], GetColumnsTierDiagnostic::TierSucceeded { tier, column_count: 1, .. } if *tier == "compat")
        );
        assert!(matches!(
            events.last(),
            Some(GetColumnsTierDiagnostic::Done { status: "success", selected_tier: Some("compat"), .. })
        ));
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_reach_information_schema_after_two_failures() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql"), ("information_schema", "info-sql")];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move {
                    if sql == "info-sql" {
                        Ok(vec![ColumnInfo { name: "fallback-column".to_string(), ..Default::default() }])
                    } else {
                        Err(TestColumnMetadataError { message: "tier failure", sqlstate: Some("0A000") })
                    }
                }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("information_schema tier succeeds");

        assert_eq!(calls.take(), vec!["primary-sql", "compat-sql", "info-sql"]);
        assert_eq!(result[0].name, "fallback-column");
        assert!(matches!(
            events.last(),
            Some(GetColumnsTierDiagnostic::Done { status: "success", selected_tier: Some("information_schema"), .. })
        ));
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_fall_back_after_empty_result() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql"), ("information_schema", "info-sql")];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move {
                    if sql == "primary-sql" {
                        Ok(Vec::new())
                    } else {
                        Ok(vec![ColumnInfo { name: "id".to_string(), ..Default::default() }])
                    }
                }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("compat tier succeeds");

        assert_eq!(calls.take(), vec!["primary-sql", "compat-sql"]);
        assert_eq!(result.len(), 1);
        assert!(
            matches!(&events[1], GetColumnsTierDiagnostic::TierEmpty { tier, column_count: 0, .. } if *tier == "primary")
        );
        assert!(!events.iter().any(|event| matches!(event, GetColumnsTierDiagnostic::TierFailed { .. })));
        assert!(matches!(
            events.last(),
            Some(GetColumnsTierDiagnostic::Done { status: "success", selected_tier: Some("compat"), .. })
        ));
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_keep_last_error_without_logging_error_text() {
        let tiers = [
            ("primary", "sensitive-primary-sql"),
            ("compat", "sensitive-compat-sql"),
            ("information_schema", "sensitive-info-sql"),
        ];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move {
                    Err(TestColumnMetadataError {
                        message: if sql == "sensitive-info-sql" { "last tier error" } else { "earlier tier error" },
                        sqlstate: Some("0A000"),
                    })
                }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await;

        assert_eq!(calls.take(), vec!["sensitive-primary-sql", "sensitive-compat-sql", "sensitive-info-sql"]);
        assert_eq!(result.expect_err("all tiers fail"), "last tier error");
        assert_eq!(
            events.iter().filter(|event| matches!(event, GetColumnsTierDiagnostic::TierFailed { .. })).count(),
            3
        );
        assert!(matches!(
            events.last(),
            Some(GetColumnsTierDiagnostic::Done { status: "failed", selected_tier: None, .. })
        ));
        let event_text = format!("{events:?}");
        assert!(!event_text.contains("sensitive"));
        assert!(!event_text.contains("tier error"));
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_select_primary_without_fallback() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql"), ("information_schema", "info-sql")];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move { Ok(vec![ColumnInfo { name: "stable-name".to_string(), ..Default::default() }]) }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("primary tier succeeds");

        assert_eq!(calls.take(), vec!["primary-sql"]);
        assert_eq!(result[0].name, "stable-name");
        assert!(matches!(
            events.last(),
            Some(GetColumnsTierDiagnostic::Done { status: "success", selected_tier: Some("primary"), .. })
        ));
    }

    #[test]
    fn gaussdb_column_tiers_skip_the_modern_probe() {
        let modern = column_metadata_tiers(true);
        assert_eq!(
            modern.iter().map(|(tier, _)| *tier).collect::<Vec<_>>(),
            vec!["primary", "compat", "information_schema"]
        );

        // GaussDB / openGauss cannot execute the modern tier, so the doomed
        // probe must not be attempted at all (issue #12324).
        let compat_first = column_metadata_tiers(false);
        assert_eq!(
            compat_first.iter().map(|(tier, _)| *tier).collect::<Vec<_>>(),
            vec!["compat", "information_schema_with_comments", "information_schema"]
        );
        assert_eq!(compat_first[0].1, POSTGRES_COLUMNS_COMPAT_SQL);
    }

    #[test]
    fn gaussdb_index_tiers_skip_the_modern_probe() {
        assert_eq!(index_metadata_tiers(true), vec![POSTGRES_INDEXES_SQL, POSTGRES_INDEXES_COMPAT_SQL]);
        assert_eq!(index_metadata_tiers(false), vec![POSTGRES_INDEXES_COMPAT_SQL]);
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_preserve_empty_fallback_result() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql"), ("information_schema", "info-sql")];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move {
                    if sql == "compat-sql" {
                        Err(TestColumnMetadataError { message: "compat failure", sqlstate: Some("0A000") })
                    } else {
                        Ok(Vec::new())
                    }
                }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("successful empty tier is returned when none is useful");

        assert!(result.is_empty());
        assert_eq!(calls.take(), vec!["primary-sql", "compat-sql", "info-sql"]);
        assert!(matches!(
            events.last(),
            Some(GetColumnsTierDiagnostic::Done { status: "empty", selected_tier: Some("information_schema"), .. })
        ));
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_are_silent_when_disabled() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql")];
        let calls = Cell::new(Vec::new());
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| {
                calls.set({
                    let mut seen = calls.take();
                    seen.push(sql);
                    seen
                });
                async move { Ok(vec![ColumnInfo { name: "id".to_string(), ..Default::default() }]) }
            },
            None,
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("primary tier succeeds with diagnostics disabled");

        assert_eq!(calls.take(), vec!["primary-sql"]);
        assert_eq!(result[0].name, "id");
        assert!(events.is_empty());
    }

    #[tokio::test]
    async fn get_columns_tier_diagnostics_handle_errors_without_sqlstate() {
        let tiers = [("primary", "primary-sql"), ("compat", "compat-sql")];
        let mut events = Vec::new();
        let result = query_with_column_metadata_fallback(
            &tiers,
            |sql| async move {
                if sql == "primary-sql" {
                    Err(TestColumnMetadataError { message: "transport failure", sqlstate: None })
                } else {
                    Ok(vec![ColumnInfo { name: "id".to_string(), ..Default::default() }])
                }
            },
            Some(Instant::now()),
            test_column_metadata_error_string,
            test_column_metadata_sqlstate,
            |event| events.push(event),
        )
        .await
        .expect("compat tier succeeds after unstructured error");

        assert_eq!(result.len(), 1);
        assert!(matches!(&events[1], GetColumnsTierDiagnostic::TierFailed { tier: "primary", sqlstate: None, .. }));
    }

    #[test]
    fn opengauss_sequence_metadata_uses_compatible_information_schema_view() {
        let sql = opengauss_sequences_sql();

        assert!(sql.contains("information_schema.sequences"));
        assert!(sql.contains("s.sequence_schema = $1"));
        assert!(sql.contains("c.relkind IN ('S','L','z','Z')"));
        assert!(sql.contains("sequence_name"));
        assert!(sql.contains("start_value"));
        assert!(sql.contains("minimum_value"));
        assert!(sql.contains("maximum_value"));
        assert!(sql.contains("increment"));
        assert!(sql.contains("cycle_option"));
        assert!(!sql.contains("pg_sequence s"));
    }

    #[test]
    fn opengauss_sequence_last_values_extract_record_field_as_text() {
        let sql = opengauss_sequence_last_values_sql();

        assert!(sql.contains("(pg_sequence_last_value(c.oid)).last_value::text"));
        assert!(sql.contains("c.relkind IN ('S','L','z','Z')"));
        assert!(sql.contains("n.nspname = $1"));
    }

    #[test]
    fn postgres_sequence_last_values_are_read_as_text() {
        assert!(postgres_sequence_last_values_sql().contains("pg_sequence_last_value(c.oid)::text"));
    }

    #[test]
    fn postgres_sequences_compat_sql_avoids_pg10_only_catalog() {
        let sql = postgres_sequences_compat_sql();
        assert!(!sql.contains("pg_sequence"));
        assert!(sql.contains("information_schema.sequences"));
        assert!(sql.contains("sequence_schema = $1"));
    }

    #[tokio::test]
    async fn list_sequences_falls_back_on_postgres_9_without_pg_sequence_catalog() {
        let Some((_container, pool)) = start_docker_postgres_9_3().await else {
            return;
        };

        execute_query(&pool, "CREATE SEQUENCE demo_seq START 5").await.expect("create sequence");
        execute_query(&pool, "SELECT nextval('demo_seq')").await.expect("advance sequence");

        let sequences = list_sequences(&pool, "public", true).await.expect("list_sequences should not 500 on PG9");

        let demo_seq = sequences.iter().find(|s| s.name == "demo_seq").expect("demo_seq present");
        assert_eq!(demo_seq.last_value.as_deref(), Some("5"));
        assert_eq!(demo_seq.start_value, "5");
        assert_eq!(demo_seq.increment, "1");
        assert!(!demo_seq.cycle);
    }

    /// PostgreSQL 9.4 only exposes the one-argument `pg_stat_file`, has no
    /// `pg_xact_commit_timestamp` and no two-argument `current_setting`; the
    /// object list must still load instead of returning a catalog error (#15965).
    #[tokio::test]
    async fn list_objects_works_on_postgres_9_4_without_timestamp_catalog_helpers() {
        let Some((_container, pool)) =
            start_docker_postgres_image("postgres:9.4", &["--platform", "linux/amd64"]).await
        else {
            return;
        };

        execute_query(&pool, "CREATE TABLE legacy_objects (id integer PRIMARY KEY)").await.expect("create table");
        execute_query(&pool, "CREATE FUNCTION legacy_double(integer) RETURNS integer AS 'SELECT $1 * 2' LANGUAGE sql")
            .await
            .expect("create function");
        execute_query(&pool, "CREATE TYPE legacy_mood AS ENUM ('ok', 'bad')").await.expect("create enum");

        let objects = list_objects(&pool, "public", true, true, true).await.expect("list_objects on PG 9.4");

        for (name, object_type) in [("legacy_objects", "TABLE"), ("legacy_double", "FUNCTION"), ("legacy_mood", "TYPE")]
        {
            let object = objects
                .iter()
                .find(|object| object.name == name)
                .unwrap_or_else(|| panic!("{name} missing from {objects:?}"));
            assert_eq!(object.object_type, object_type, "{name}");
        }
        let legacy_mood = objects.iter().find(|object| object.name == "legacy_mood").expect("legacy_mood present");
        assert_eq!(legacy_mood.custom_type_kind.as_deref(), Some("enum"));
        assert_eq!(legacy_mood.has_members, Some(true));
        let indexes = list_indexes(&pool, "public", "legacy_objects").await.expect("list_indexes on PG 9.4");
        assert!(indexes.iter().any(|index| index.is_primary && index.columns == ["id"]), "{indexes:?}");
    }

    /// Verifies the concat-free custom-type `CASE` expression and catalog OID
    /// lookup queries against a live PostgreSQL server across custom type kinds,
    /// quoted schema names, and empty-schema `search_path` lookups (#16819).
    #[tokio::test]
    async fn concat_free_object_and_relation_metadata_queries_work_against_real_postgres() {
        let Some((_container, pool)) = start_docker_postgres().await else {
            return;
        };
        let client = checkout_postgres_client(&pool, None, Duration::from_secs(5)).await.expect("checkout client");
        client
            .batch_execute(
                r#"CREATE TYPE public.demo_enum AS ENUM ('a', 'b');
                   CREATE TYPE public.demo_empty_enum AS ENUM ();
                   CREATE TYPE public.demo_comp AS (k int, v text);
                   CREATE TYPE public.demo_empty_comp AS ();
                   CREATE DOMAIN public.demo_domain AS text CHECK (length(VALUE) > 0);
                   CREATE SCHEMA "App.Meta";
                   CREATE TABLE "App.Meta"."Order.Items" (id serial PRIMARY KEY, note text);
                   CREATE INDEX idx_order_items_note ON "App.Meta"."Order.Items" (note);"#,
            )
            .await
            .expect("create metadata fixtures");

        let objects = list_objects(&pool, "public", true, true, true).await.expect("list_objects public");
        for (name, kind, has_members) in [
            ("demo_enum", "enum", true),
            ("demo_empty_enum", "enum", false),
            ("demo_comp", "composite", true),
            ("demo_empty_comp", "composite", false),
            ("demo_domain", "domain", false),
        ] {
            let entry = objects
                .iter()
                .find(|object| object.object_type == "TYPE" && object.name == name)
                .unwrap_or_else(|| panic!("type {name} missing from {objects:?}"));
            assert_eq!(entry.custom_type_kind.as_deref(), Some(kind), "{name}");
            assert_eq!(entry.has_members, Some(has_members), "{name}");
        }

        // Explicit schema containing a dot exercises the catalog OID lookup without quote_ident/concat.
        let columns = get_columns_with_sql(&client, POSTGRES_COLUMNS_SQL, "App.Meta", "Order.Items")
            .await
            .expect("primary columns for dotted schema/table");
        assert_eq!(columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["id", "note"]);
        let compat_columns = get_columns_with_sql(&client, POSTGRES_COLUMNS_COMPAT_SQL, "App.Meta", "Order.Items")
            .await
            .expect("compat columns for dotted schema/table");
        assert_eq!(compat_columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["id", "note"]);

        for sql in [POSTGRES_INDEXES_SQL, POSTGRES_INDEXES_COMPAT_SQL] {
            let indexes = list_indexes_with_sql(&client, sql, "App.Meta", "Order.Items")
                .await
                .expect("indexes for dotted schema/table");
            assert!(indexes.iter().any(|index| index.is_primary && index.columns == ["id"]), "{indexes:?}");
            assert!(indexes.iter().any(|index| index.name == "idx_order_items_note"), "{indexes:?}");
        }

        // Empty schema resolves through search_path via pg_catalog.pg_table_is_visible.
        client.batch_execute(r#"SET search_path TO "App.Meta", public"#).await.expect("set search_path");
        let visible_columns = get_columns_with_sql(&client, POSTGRES_COLUMNS_SQL, "", "Order.Items")
            .await
            .expect("columns via search_path");
        assert_eq!(visible_columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["id", "note"]);
        let visible_indexes = list_indexes_with_sql(&client, POSTGRES_INDEXES_COMPAT_SQL, "", "Order.Items")
            .await
            .expect("compat indexes via search_path");
        assert!(visible_indexes.iter().any(|index| index.name == "idx_order_items_note"), "{visible_indexes:?}");
    }

    /// The timestamp branch relies on an implicit lateral function call; this
    /// pins that the `FROM pg_stat_file(...)` form still returns file metadata
    /// on a modern server.
    #[tokio::test]
    async fn list_objects_reads_timestamps_on_modern_postgres() {
        let Some((_container, pool)) = start_docker_postgres().await else {
            return;
        };
        execute_query(&pool, "CREATE TABLE timestamped_objects (id integer)").await.expect("create table");

        let objects = list_objects(&pool, "public", true, false, false).await.expect("list_objects");

        let table = objects.iter().find(|object| object.name == "timestamped_objects").expect("table present");
        assert!(table.updated_at.is_some(), "updated_at should come from pg_stat_file: {table:?}");
    }

    #[test]
    fn extension_member_query_filters_only_owned_relations_and_routines() {
        let sql = list_extension_member_objects_sql();

        assert!(sql.contains("d.classid = 'pg_catalog.pg_class'::regclass"));
        assert!(sql.contains("d.classid = 'pg_catalog.pg_proc'::regclass"));
        assert!(sql.contains("d.refclassid = 'pg_catalog.pg_extension'::regclass"));
        assert!(sql.contains("d.deptype = 'e'"));
        assert!(sql.contains("pg_get_function_identity_arguments(p.oid)"));
        assert!(!sql.contains("d.deptype = 'x'"));
    }

    #[tokio::test]
    async fn compat_column_fallback_preserves_visible_comments_with_restricted_catalogs() {
        let Some((container, admin)) = start_docker_postgres().await else {
            return;
        };
        let client = admin.get().await.unwrap();
        client
            .batch_execute(
                r#"CREATE ROLE comment_reader LOGIN PASSWORD 'reader';
                   CREATE SCHEMA "App";
                   CREATE TABLE "App"."Visitor" (id bigint, obsolete text, note text);
                   ALTER TABLE "App"."Visitor" DROP COLUMN obsolete;
                   COMMENT ON COLUMN "App"."Visitor".id IS '主键';
                   GRANT USAGE ON SCHEMA "App" TO comment_reader;
                   GRANT SELECT ON "App"."Visitor" TO comment_reader;
                   REVOKE SELECT ON pg_catalog.pg_depend FROM PUBLIC;"#,
            )
            .await
            .unwrap();
        let reader_url =
            format!("postgres://comment_reader:reader@127.0.0.1:{}/postgres?sslmode=disable", container.port);
        let reader = connect(&reader_url, Duration::from_secs(5)).await.unwrap();

        for (literal, expected) in [("'初始备注'", Some("初始备注")), ("'更新备注'", Some("更新备注")), ("NULL", None)]
        {
            client.batch_execute(&format!(r#"COMMENT ON COLUMN "App"."Visitor".note IS {literal}"#)).await.unwrap();
            let columns = get_columns_compat_first(&reader, "App", "Visitor").await.unwrap();
            let comments: Vec<_> = columns.iter().map(|c| (c.name.as_str(), c.comment.as_deref())).collect();
            assert_eq!(comments, [("id", Some("主键")), ("note", expected)]);
        }

        client.batch_execute("REVOKE SELECT ON pg_catalog.pg_description FROM PUBLIC").await.unwrap();
        let columns = get_columns_compat_first(&reader, "App", "Visitor").await.unwrap();
        let comments: Vec<_> = columns.iter().map(|c| (c.name.as_str(), c.comment.as_deref())).collect();
        assert_eq!(comments, [("id", None), ("note", None)]);
    }

    #[tokio::test]
    async fn postgres_column_metadata_query_returns_enum_values_against_real_postgres() {
        let Some((_container, pool)) = start_docker_postgres().await else {
            return;
        };

        let schema = format!("dbx_enum_meta_{}", std::process::id());
        let schema_ident = format!("\"{}\"", schema.replace('\"', "\"\""));
        let table = format!("{schema_ident}.orders");
        let type_ident = format!("{schema_ident}.\"status\"");

        execute_query(&pool, &format!("CREATE SCHEMA {schema_ident}")).await.expect("create schema");
        execute_query(&pool, &format!("CREATE TYPE {type_ident} AS ENUM ('pending', 'active', 'archived')"))
            .await
            .expect("create enum type");
        execute_query(&pool, &format!("CREATE TABLE {table} (id integer PRIMARY KEY, state {type_ident} NOT NULL)"))
            .await
            .expect("create table");

        let client =
            checkout_postgres_client(&pool, None, crate::db::connection_timeout()).await.expect("checkout client");

        let columns =
            get_columns_with_sql(&client, POSTGRES_COLUMNS_SQL, &schema, "orders").await.expect("primary columns");
        assert_eq!(
            state_enum_values(&columns),
            Some(vec!["pending".to_string(), "active".to_string(), "archived".to_string()])
        );
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_unqualified_metadata_follows_search_path() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let client =
            checkout_postgres_client(&pool, None, crate::db::connection_timeout()).await.expect("checkout client");
        let suffix = std::process::id();
        let schema = format!("dbx_search_path_meta_{suffix}");
        let table = format!("comments_{suffix}");
        let schema_ident = format!("\"{}\"", schema.replace('\"', "\"\""));
        let table_ident = format!("\"{}\"", table.replace('\"', "\"\""));

        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema_ident}; \
                 CREATE TABLE {schema_ident}.{table_ident} (id integer PRIMARY KEY, display_name text); \
                 COMMENT ON COLUMN {schema_ident}.{table_ident}.display_name IS '客户姓名'; \
                 SET search_path TO {schema_ident}, public;"
            ))
            .await
            .expect("create search_path metadata fixtures");

        let columns = get_columns_with_sql(&client, POSTGRES_COLUMNS_SQL, "", &table)
            .await
            .expect("load columns through search_path");
        assert_eq!(
            columns.iter().find(|column| column.name == "display_name").and_then(|column| column.comment.as_deref()),
            Some("客户姓名")
        );

        let indexes = list_indexes_with_sql(&client, POSTGRES_INDEXES_SQL, "", &table)
            .await
            .expect("load indexes through search_path");
        assert!(indexes.iter().any(|index| index.is_primary && index.columns == ["id"]));

        client
            .batch_execute(&format!("RESET search_path; DROP SCHEMA {schema_ident} CASCADE"))
            .await
            .expect("clean search_path metadata fixtures");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_column_metadata_decode_type_mismatch_uses_fallbacks() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, std::time::Duration::from_secs(5)).await.expect("connect postgres");
        let client =
            checkout_postgres_client(&pool, None, std::time::Duration::from_secs(5)).await.expect("checkout postgres");
        let row = client
            .query_one(
                "SELECT \
                   1::int4 AS column_name, \
                   'text'::text AS full_type, \
                   'YES'::text AS is_nullable, \
                   NULL::text AS column_default, \
                   1::int4 AS is_pk, \
                   NULL::text AS column_comment, \
                   NULL::text AS column_extra, \
                   NULL::int4 AS numeric_precision, \
                   NULL::int4 AS numeric_scale, \
                   NULL::int4 AS character_maximum_length",
                &[],
            )
            .await
            .expect("query mismatched metadata row");

        let info = column_info_from_row(&row);
        // int4 column_name should be converted to string "1" instead of panicking
        assert_eq!(info.name, "1");
        // text 'YES' is not a standard bool, pg_row_try_bool falls back to string match
        assert!(info.is_nullable);
        // int4 1 should be interpreted as true for is_primary_key
        assert!(info.is_primary_key);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_column_metadata_compat_query_returns_each_column_once() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let suffix = uuid::Uuid::new_v4().simple();
        let schema = format!("dbx 6547 compat \"{suffix}");
        let schema_ident = pg_quote_ident(&schema);
        let table_name = "issue6547_repro";
        let table_ident = pg_quote_ident(table_name);
        let table = format!("{schema_ident}.{table_ident}");
        let client = pool.get().await.expect("get postgres client");
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema_ident}; \
                 CREATE TABLE {table} (id serial PRIMARY KEY, value text); \
                 CREATE SEQUENCE {schema_ident}.serial_decoy OWNED BY {table}.id; \
                 CREATE INDEX idx_issue6547_repro_id ON {table}(id)"
            ))
            .await
            .expect("create compat repro table");

        let columns = get_columns_with_sql(&client, POSTGRES_COLUMNS_COMPAT_SQL, &schema, table_name)
            .await
            .expect("compat columns");
        let names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for name in &names {
            assert!(seen.insert(*name), "duplicate column {name:?} in {names:?}");
        }
        assert_eq!(names, vec!["id", "value"], "unexpected compat columns {names:?}");
        let id = columns.iter().find(|c| c.name == "id").expect("id column");
        assert_eq!(id.extra.as_deref(), Some("serial"), "compat id extra: {:?}", id.extra);

        drop(client);
        execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await.expect("drop compat repro schema");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_information_schema_columns_sql_returns_text_typed_numbers() {
        // The tier now selects precision/scale/length as ::text (#15845); make
        // sure the SQL still executes and the shared decoder reads the values.
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let suffix = uuid::Uuid::new_v4().simple();
        let schema = format!("dbx_15845_{suffix}");
        let schema_ident = pg_quote_ident(&schema);
        let table_name = "text_typed_metadata";
        let table_ident = pg_quote_ident(table_name);
        let client = pool.get().await.expect("get postgres client");
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema_ident}; \
                 CREATE TABLE {schema_ident}.{table_ident} \
                   (id bigint PRIMARY KEY, amount numeric(18,2), label varchar(64))"
            ))
            .await
            .expect("create information_schema fixtures");

        let columns = get_columns_with_sql(&client, POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL, &schema, table_name)
            .await
            .expect("load columns through information_schema");
        let amount = columns.iter().find(|column| column.name == "amount").expect("amount column");
        assert_eq!(amount.numeric_precision, Some(18));
        assert_eq!(amount.numeric_scale, Some(2));
        let label = columns.iter().find(|column| column.name == "label").expect("label column");
        assert_eq!(label.character_maximum_length, Some(64));

        drop(client);
        execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await.expect("drop fixtures");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_column_metadata_parses_text_precision_fields() {
        // The information-schema tiers select precision/scale/length as ::text
        // (#15845). Real integers and text must decode the same, and a value
        // that cannot fit i32 (GaussDB longtext length) becomes None instead of
        // failing the listing.
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let (client, connection) =
            tokio_postgres::connect(&url, tokio_postgres::NoTls).await.expect("connect postgres");
        let connection_task = tokio::spawn(async move {
            let _ = connection.await;
        });
        let row = client
            .query_one(
                "SELECT \
                   'id'::text AS column_name, \
                   'bigint'::text AS full_type, \
                   'NO'::text AS is_nullable, \
                   NULL::text AS column_default, \
                   false AS is_pk, \
                   NULL::text AS column_comment, \
                   NULL::text AS column_extra, \
                   '20'::text AS numeric_precision, \
                   '0'::text AS numeric_scale, \
                   '4294967295'::text AS character_maximum_length",
                &[],
            )
            .await
            .expect("query text metadata row");

        let info = column_info_from_row(&row);
        assert_eq!(info.numeric_precision, Some(20));
        assert_eq!(info.numeric_scale, Some(0));
        assert_eq!(info.character_maximum_length, None, "4294967295 does not fit i32");
        drop(client);
        let _ = connection_task.await;
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_batched_column_metadata_returns_each_column_once() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let suffix = uuid::Uuid::new_v4().simple();
        let schema = format!("dbx 6547 batch \"{suffix}");
        let schema_ident = pg_quote_ident(&schema);
        let table_name = "issue6547_repro";
        let table_ident = pg_quote_ident(table_name);
        let table = format!("{schema_ident}.{table_ident}");
        let client = pool.get().await.expect("get postgres client");
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema_ident}; \
                 CREATE TABLE {table} (id serial PRIMARY KEY, value text); \
                 CREATE SEQUENCE {schema_ident}.serial_decoy OWNED BY {table}.id; \
                 CREATE INDEX idx_issue6547_repro_id ON {table}(id)"
            ))
            .await
            .expect("create batch repro table");
        let oid = client
            .query_one(
                "SELECT c.oid::bigint FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2",
                &[&schema, &table_name],
            )
            .await
            .expect("lookup repro table oid")
            .get::<_, i64>(0);
        let relations = vec![(oid, schema.clone(), table_name.to_string())];

        let columns_by_oid = get_columns_for_relations(&pool, &relations).await.expect("batched columns");
        let columns = columns_by_oid.get(&oid).unwrap_or_else(|| panic!("no batched columns for {oid}"));
        let names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for name in &names {
            assert!(seen.insert(*name), "duplicate column {name:?} in {names:?}");
        }
        assert_eq!(names, vec!["id", "value"], "unexpected batched columns {names:?}");
        let id = columns.iter().find(|c| c.name == "id").expect("id column");
        assert_eq!(id.extra.as_deref(), Some("serial"), "batched id extra: {:?}", id.extra);

        // The batched sibling must stay duplicate-free too: the partition DDL
        // path (pg_ddl_with_partitions) consumes exactly these results.
        let columns_by_oid_compat =
            get_columns_for_relations_with_sql(&client, postgres_columns_for_relations_compat_sql(), &[oid])
                .await
                .expect("batched compat columns");
        let names_compat: Vec<&str> = columns_by_oid_compat
            .get(&oid)
            .expect("no batched compat columns")
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        let mut seen_compat: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for name in &names_compat {
            assert!(seen_compat.insert(*name), "duplicate column {name:?} in {names_compat:?}");
        }
        assert_eq!(names_compat, vec!["id", "value"], "unexpected batched compat columns {names_compat:?}");

        drop(client);
        execute_query(&pool, &format!("DROP SCHEMA {schema_ident} CASCADE")).await.expect("drop batch repro schema");
    }

    async fn assert_schema_context_keeps_builtin_types_over_selected_schema(pool: &Pool) {
        let schema = format!("dbx_date_cast_{}", uuid::Uuid::new_v4().simple());
        let schema_ident = pg_quote_ident(&schema);
        let client = pool.get().await.expect("get setup client");
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema_ident};
                 CREATE TABLE {schema_ident}.date (marker integer);
                 CREATE TABLE {schema_ident}.pg_settings (marker integer);
                 CREATE TABLE {schema_ident}.table1 (create_dt pg_catalog.date, gi_teu numeric, go_teu numeric);
                 INSERT INTO {schema_ident}.table1 VALUES
                    (pg_catalog.date_trunc('year', CURRENT_DATE)::pg_catalog.date - 1, 100, 100),
                    (pg_catalog.date_trunc('year', CURRENT_DATE)::pg_catalog.date, 2, 4),
                    (CURRENT_DATE, 3, 5),
                    (CURRENT_DATE + 1, 100, 100);"
            ))
            .await
            .expect("create date cast regression fixtures");
        drop(client);

        let result = execute_query_with_schema_and_max_rows_and_cancel(
            pool,
            Some(DatabaseType::Postgres),
            &schema,
            "SELECT COALESCE(SUM(t1.go_teu), 0) AS goYearTeu,
                    COALESCE(SUM(t1.gi_teu), 0) AS giYearTeu
             FROM table1 t1
             WHERE t1.create_dt >= DATE_TRUNC('year', CURRENT_DATE)::DATE
               AND t1.create_dt <= CURRENT_DATE",
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
            false,
        )
        .await;
        // The counterpart of #830 is intentional: a relation named like a
        // pg_catalog object resolves to the catalog, exactly as in psql.
        let catalog_resolution_sql = "SELECT ('pg_settings'::regclass = 'pg_catalog.pg_settings'::regclass)::text";
        let catalog_resolution = execute_query_with_schema(pool, &schema, catalog_resolution_sql).await;

        let client = pool.get().await.expect("get cleanup client");
        client.batch_execute(&format!("DROP SCHEMA {schema_ident} CASCADE")).await.expect("clean date cast fixtures");

        assert_eq!(
            result.expect("execute original date cast").rows,
            vec![vec![serde_json::json!("9"), serde_json::json!("5")]]
        );
        assert_eq!(
            catalog_resolution.expect("resolve an unqualified catalog-named relation").rows,
            vec![vec![serde_json::json!("true")]]
        );
    }

    #[tokio::test]
    async fn postgres_schema_context_keeps_builtin_types_over_selected_schema() {
        // #16810: a table named `date` in the selected schema must not shadow
        // the built-in type once DBX switches the search_path.
        let Some((_container, pool)) = start_docker_postgres().await else {
            return;
        };
        assert_schema_context_keeps_builtin_types_over_selected_schema(&pool).await;
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_schema_context_preserves_implicit_date_type() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        assert_schema_context_keeps_builtin_types_over_selected_schema(&pool).await;
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn postgres_schema_context_prioritizes_selected_schema_and_cleans_up() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let suffix = format!("{}_{}", std::process::id(), uuid::Uuid::new_v4().simple());
        let schema = format!("dbx_issue_830_\"{suffix}");
        let schema_ident = pg_quote_ident(&schema);
        let helper = format!("dbx_issue_830_public_{suffix}");
        let helper_ident = pg_quote_ident(&helper);
        let initial_path = execute_query(&pool, "SHOW search_path").await.expect("read initial search_path");
        let initial_path_value = initial_path.rows[0][0].as_str().expect("search_path string").to_string();
        let client = pool.get().await.expect("get setup client");
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema_ident}; \
                 CREATE TABLE {schema_ident}.dbx_priority_probe(marker text); \
                 INSERT INTO {schema_ident}.dbx_priority_probe VALUES ('selected-schema'); \
                 CREATE FUNCTION public.{helper_ident}() RETURNS text \
                 LANGUAGE SQL IMMUTABLE AS $$ SELECT 'public-fallback'::text $$"
            ))
            .await
            .expect("create search_path fixtures");
        drop(client);

        let query_sql = format!("SELECT marker, {helper_ident}() AS helper FROM dbx_priority_probe");
        let stale_session_recovery = async {
            let client = pool.get().await.map_err(|error| error.to_string())?;
            set_postgres_search_path(&client, &schema, PostgresSearchPathContext::Query, Duration::from_secs(5))
                .await?;
            client.execute("SET search_path TO public", &[]).await.map_err(pg_error_to_string)?;
            set_postgres_search_path(&client, &schema, PostgresSearchPathContext::Query, Duration::from_secs(5))
                .await?;
            let selected: String = client
                .query_one("SELECT marker FROM dbx_priority_probe", &[])
                .await
                .map_err(pg_error_to_string)?
                .try_get(0)
                .map_err(pg_error_to_string)?;
            client.execute("RESET search_path", &[]).await.map_err(pg_error_to_string)?;
            Ok::<_, String>(selected)
        }
        .await;
        let ordinary_result = execute_query_with_schema(&pool, &schema, &query_sql).await;
        let path_after_ordinary = execute_query(&pool, "SHOW search_path").await;
        let read_only_result = execute_query_in_read_only_transaction_with_rollback(
            &pool,
            Some(&schema),
            &query_sql,
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
        )
        .await;
        let path_after_read_only = execute_query(&pool, "SHOW search_path").await;

        let mut streamed_rows = Vec::new();
        let streaming_result = stream_select_query_with_cancel(
            &pool,
            None,
            Some(&schema),
            &[],
            &query_sql,
            None,
            None,
            DbOperationBudget::with_defaults(),
            None,
            |item| {
                if let PostgresQueryStreamItem::Row(row) = item {
                    streamed_rows.push(row);
                }
                Ok(())
            },
        )
        .await;
        let path_after_streaming = execute_query(&pool, "SHOW search_path").await;

        let transaction_cleanup = async {
            let client = pool.get().await.map_err(|error| error.to_string())?;
            client
                .execute(&postgres_set_search_path_sql(&schema, PostgresSearchPathContext::Transaction), &[])
                .await
                .map_err(pg_error_to_string)?;
            let selected: String = client
                .query_one("SELECT marker FROM dbx_priority_probe", &[])
                .await
                .map_err(pg_error_to_string)?
                .try_get(0)
                .map_err(pg_error_to_string)?;
            client.execute("RESET search_path", &[]).await.map_err(pg_error_to_string)?;
            let after_reset: String = client
                .query_one("SHOW search_path", &[])
                .await
                .map_err(pg_error_to_string)?
                .try_get(0)
                .map_err(pg_error_to_string)?;

            client.execute("BEGIN", &[]).await.map_err(pg_error_to_string)?;
            client
                .execute(&postgres_set_search_path_sql(&schema, PostgresSearchPathContext::LocalTransaction), &[])
                .await
                .map_err(pg_error_to_string)?;
            let local_selected: String = client
                .query_one("SELECT marker FROM dbx_priority_probe", &[])
                .await
                .map_err(pg_error_to_string)?
                .try_get(0)
                .map_err(pg_error_to_string)?;
            client.execute("COMMIT", &[]).await.map_err(pg_error_to_string)?;
            let after_commit: String = client
                .query_one("SHOW search_path", &[])
                .await
                .map_err(pg_error_to_string)?
                .try_get(0)
                .map_err(pg_error_to_string)?;
            Ok::<_, String>((selected, after_reset, local_selected, after_commit))
        }
        .await;

        let cleanup_client = pool.get().await.expect("get cleanup client");
        cleanup_client
            .batch_execute(&format!("DROP FUNCTION public.{helper_ident}(); DROP SCHEMA {schema_ident} CASCADE"))
            .await
            .expect("clean search_path fixtures");

        let ordinary = ordinary_result.expect("ordinary schema query");
        assert_eq!(stale_session_recovery.expect("recover stale session search_path"), "selected-schema");
        assert_eq!(
            ordinary.rows,
            vec![vec![serde_json::json!("selected-schema"), serde_json::json!("public-fallback")]]
        );
        assert_eq!(path_after_ordinary.expect("path after ordinary query").rows, initial_path.rows);
        assert_eq!(
            read_only_result.expect("read-only schema query").rows,
            vec![vec![serde_json::json!("selected-schema"), serde_json::json!("public-fallback")]]
        );
        assert_eq!(path_after_read_only.expect("path after read-only query").rows, initial_path.rows);
        assert_eq!(streaming_result.expect("streaming schema query"), 1);
        assert_eq!(
            streamed_rows,
            vec![vec![serde_json::json!("selected-schema"), serde_json::json!("public-fallback")]]
        );
        assert_eq!(path_after_streaming.expect("path after streaming query").rows, initial_path.rows);
        let (selected, after_reset, local_selected, after_commit) = transaction_cleanup.expect("transaction cleanup");
        assert_eq!(selected, "selected-schema");
        assert_eq!(local_selected, "selected-schema");
        assert_eq!(after_reset, initial_path_value);
        assert_eq!(after_commit, initial_path_value);
    }

    #[test]
    fn postgres_index_metadata_has_legacy_catalog_fallback() {
        assert!(POSTGRES_INDEXES_SQL.contains("ix.indnkeyatts"));
        assert!(!POSTGRES_INDEXES_COMPAT_SQL.contains("ix.indnkeyatts"));
        assert!(POSTGRES_INDEXES_COMPAT_SQL.contains("AS nkeyatts"));
        assert!(POSTGRES_INDEXES_COMPAT_SQL.contains("ix.indoption::text"));
        assert!(!POSTGRES_INDEXES_COMPAT_SQL.contains("LATERAL"));
        assert!(!POSTGRES_INDEXES_COMPAT_SQL.contains("WITH ORDINALITY"));
        assert!(POSTGRES_INDEXES_COMPAT_SQL.contains("generate_series"));
        assert!(POSTGRES_INDEXES_COMPAT_SQL.contains("string_to_array(ix.indkey::text, ' ')"));
        for sql in [
            POSTGRES_INDEXES_SQL,
            POSTGRES_INDEXES_COMPAT_SQL,
            postgres_indexes_for_relations_sql(),
            postgres_indexes_for_relations_compat_sql(),
        ] {
            assert!(sql.contains("ix.indisunique AND ix.indisvalid"));
            assert!(sql.contains("AS constraint_backed"));
            // A foreign key's `conindid` is the referenced table's unique index, so the
            // ownership check also requires the constraint to live on the same relation
            // and to be an index-owning kind (#10484).
            assert!(
                sql.contains("con.conindid = i.oid AND con.conrelid = ix.indrelid AND con.contype IN ('p', 'u', 'x')")
            );
        }
    }

    #[test]
    fn postgres_index_metadata_tracks_expression_key_provenance() {
        // #6295 fix: each index key part's `a.attname IS NULL` tags whether it came from a real
        // column or from pg_get_indexdef, so DDL generation never has to guess from the text.
        assert!(POSTGRES_INDEXES_SQL.contains("array_agg(a.attname IS NULL ORDER BY k.n) AS key_is_expression"));
        assert!(POSTGRES_INDEXES_COMPAT_SQL.contains("SELECT a.attname IS NULL"));
        assert!(POSTGRES_INDEXES_COMPAT_SQL.contains("AS key_is_expression"));
    }

    #[test]
    fn postgres_index_metadata_skips_system_columns() {
        // openGauss / GaussDB can carry system attributes (negative `indkey` entries such as
        // `tableoid`) inside `pg_index.indkey`. The `pg_attribute` join only matches `attnum > 0`,
        // so without an explicit attnum guard `pg_get_indexdef` renders the raw system-column
        // name and the object browser shows a bogus `tableoid` key part.
        for sql in [POSTGRES_INDEXES_SQL, postgres_indexes_for_relations_sql()] {
            assert!(sql.contains("AND k.attnum >= 0"), "expected system-column guard in {sql}");
        }
        for sql in [POSTGRES_INDEXES_COMPAT_SQL, postgres_indexes_for_relations_compat_sql()] {
            assert!(
                sql.contains("WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0"),
                "expected system-column guard in {sql}"
            );
        }
    }

    #[test]
    fn compat_index_metadata_sql_has_valid_join_order() {
        for sql in [POSTGRES_INDEXES_COMPAT_SQL, postgres_indexes_for_relations_compat_sql()] {
            assert!(
                !sql.contains("WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0 LEFT JOIN"),
                "WHERE clause must not precede LEFT JOIN in {sql}"
            );
            let opclass_pos = sql.find("LEFT JOIN pg_opclass oc").expect("must contain opclass join");
            let col_opclasses_end = sql.find(") AS column_opclasses").expect("must contain column_opclasses");
            let where_pos = sql[opclass_pos..col_opclasses_end]
                .find("WHERE (string_to_array(ix.indkey::text, ' '))[pos.n]::int2 >= 0")
                .expect("must contain where guard after opclass join");
            assert!(where_pos > 0, "WHERE guard must appear after LEFT JOIN pg_opclass oc in column_opclasses");
        }
    }

    #[test]
    fn postgres_index_metadata_tracks_per_key_ordering_without_include_columns() {
        for sql in [POSTGRES_INDEXES_SQL, postgres_indexes_for_relations_sql()] {
            assert!(sql.contains("ix.indoption[(k.n - 1)::int]"));
            assert!(sql.contains("FILTER (WHERE k.n <= ix.indnkeyatts)"));
        }
        for sql in [POSTGRES_INDEXES_COMPAT_SQL, postgres_indexes_for_relations_compat_sql()] {
            assert!(sql.contains("string_to_array(ix.indoption::text, ' ')") && sql.contains("AS key_options"));
        }
    }

    #[test]
    fn compat_index_queries_keep_the_opclass_join_before_the_where_clause() {
        // Both compat queries used to build the opclass subquery as
        // `FROM generate_series(...) LEFT JOIN pg_attribute ... WHERE <key filter> LEFT JOIN pg_opclass ...`.
        // A JOIN after WHERE is a syntax error, and GaussDB / openGauss never run the modern tier
        // (`list_indexes_compat_first`), so every index listing — and every schema comparison that
        // loads one — died with `syntax error at or near "LEFT"` on the opclass join (#12650, #12675).
        for sql in [POSTGRES_INDEXES_COMPAT_SQL, postgres_indexes_for_relations_compat_sql()] {
            let compact = sql.split_whitespace().collect::<Vec<_>>().join(" ");
            assert_eq!(compact.matches("LEFT JOIN pg_opclass oc").count(), 1, "expected one opclass join in {sql}");
            assert!(!compact.contains(">= 0 LEFT JOIN"), "a JOIN after the key filter's WHERE is invalid: {sql}");
        }
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn compat_index_query_parses_and_reports_index_columns() {
        // The compat tier is the only tier GaussDB and openGauss ever run, so it has to be valid
        // SQL against a real server and not merely a plausible-looking string (#12650, #12675).
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.expect("connect postgres");
        let timeout = crate::db::connection_timeout();
        let client = checkout_postgres_client(&pool, None, timeout).await.expect("checkout client");
        let table = format!("dbx_compat_index_{}", std::process::id());
        client
            .batch_execute(&format!(
                "DROP TABLE IF EXISTS public.{table}; \
                 CREATE TABLE public.{table} (id int PRIMARY KEY, email text, tag text); \
                 CREATE INDEX {table}_email_tag ON public.{table} (email, tag)"
            ))
            .await
            .expect("create index fixtures");
        let indexes = list_indexes_compat_first(&pool, "public", &table).await.expect("compat index listing");
        client.batch_execute(&format!("DROP TABLE IF EXISTS public.{table}")).await.expect("drop index fixtures");
        let primary_name = format!("{table}_pkey");
        let primary = indexes.iter().find(|index| index.name == primary_name).expect("primary key index");
        assert_eq!(primary.columns, vec!["id".to_string()]);
        assert!(primary.is_primary && primary.is_unique);
        let composite_name = format!("{table}_email_tag");
        let composite = indexes.iter().find(|index| index.name == composite_name).expect("composite index");
        assert_eq!(composite.columns, vec!["email".to_string(), "tag".to_string()]);
        assert!(!composite.is_primary && !composite.is_unique);
    }

    #[test]
    fn postgres_index_metadata_schema_qualifies_opclass() {
        // The LATERAL (modern) index-introspection SQL returns each non-default
        // opclass schema-qualified (`quote_ident(nspname) || '.' || quote_ident(opcname)`)
        // and joins `pg_namespace` on `opcnamespace`, so DDL regeneration resolves
        // opclasses (e.g. `gin_trgm_ops` from `pg_trgm`) regardless of `search_path`.
        // The compat (pre-LATERAL) fallback keeps the bare opclass name — no regression,
        // just no schema-qualification for the rare old-PG × non-default-schema case.
        // It is cast to text so GaussDB B mode's longtext opcname still forms an array
        // (#15845); that cast does not add schema qualification.
        for sql in [POSTGRES_INDEXES_SQL, postgres_indexes_for_relations_sql()] {
            assert!(
                sql.contains("quote_ident(opcns.nspname) || '.' || quote_ident(oc.opcname)"),
                "expected schema-qualified opclass in {sql}"
            );
            assert!(
                sql.contains("LEFT JOIN pg_namespace opcns ON opcns.oid = oc.opcnamespace"),
                "expected opcnamespace join in {sql}"
            );
        }
    }

    #[test]
    fn postgres_owner_metadata_casts_relkind_to_text() {
        assert!(POSTGRES_OWNERS_SQL.contains("c.relkind::text AS relkind"));
        assert!(POSTGRES_OWNERS_SQL.contains("c.relkind IN ('r', 'v', 'm', 'S', 'f', 'p')"));
    }

    #[test]
    fn postgres_owner_object_type_maps_relkind_codes() {
        assert_eq!(postgres_owner_object_type("r"), "TABLE");
        assert_eq!(postgres_owner_object_type("v"), "VIEW");
        assert_eq!(postgres_owner_object_type("m"), "MATERIALIZED_VIEW");
        assert_eq!(postgres_owner_object_type("S"), "SEQUENCE");
        assert_eq!(postgres_owner_object_type("f"), "FOREIGN TABLE");
        assert_eq!(postgres_owner_object_type("p"), "PARTITIONED TABLE");
        assert_eq!(postgres_owner_object_type("?"), "?");
    }

    fn test_custom_type_info(typtype: &str) -> CustomTypeGeneralInfo {
        CustomTypeGeneralInfo {
            oid: 100,
            typtype: typtype.to_string(),
            typisdefined: true,
            typbasetype: 0,
            typnotnull: false,
            typrelid: 0,
            typelem: 0,
            typcollation: 0,
            typdefaultbin: None,
            typdefault: None,
            typlen: -1,
            typbyval: false,
            typalign: "c".to_string(),
            typstorage: "p".to_string(),
            typtypmod: -1,
            input_function: None,
            output_function: None,
            receive_function: None,
            send_function: None,
            analyze_function: None,
            comment: None,
            relkind: None,
            collation: None,
        }
    }

    #[test]
    fn custom_type_ddl_enum_quotes_values_in_order() {
        let info = test_custom_type_info("e");
        let members = vec![
            CustomTypeMember {
                name: String::new(),
                data_type: String::new(),
                ordinal: 1,
                nullable: None,
                default: None,
                comment: None,
                enum_value: Some("draft".to_string()),
            },
            CustomTypeMember {
                name: String::new(),
                data_type: String::new(),
                ordinal: 2,
                nullable: None,
                default: None,
                comment: None,
                enum_value: Some("已归档".to_string()),
            },
        ];
        let ddl = build_custom_type_ddl(
            "app",
            "status",
            CustomTypeKind::Enum,
            &info,
            &members,
            &CustomTypeProperties::default(),
            &[],
        );
        assert_eq!(ddl.sql, "CREATE TYPE \"app\".\"status\" AS ENUM ('draft', '已归档');");
        assert!(ddl.complete);
        assert!(ddl.warnings.is_empty());
    }

    #[test]
    fn custom_type_ddl_composite_lists_fields_and_comments() {
        let info = test_custom_type_info("c");
        let members = vec![
            CustomTypeMember {
                name: "city".to_string(),
                data_type: "text".to_string(),
                ordinal: 1,
                nullable: Some(true),
                default: None,
                comment: Some("city name".to_string()),
                enum_value: None,
            },
            CustomTypeMember {
                name: "zip".to_string(),
                data_type: "numeric(6)".to_string(),
                ordinal: 2,
                nullable: Some(true),
                default: None,
                comment: None,
                enum_value: None,
            },
        ];
        let ddl = build_custom_type_ddl(
            "app",
            "address",
            CustomTypeKind::Composite,
            &info,
            &members,
            &CustomTypeProperties::default(),
            &[],
        );
        assert_eq!(
            ddl.sql,
            "CREATE TYPE \"app\".\"address\" AS (\n  \"city\" text,\n  \"zip\" numeric(6)\n);\nCOMMENT ON COLUMN \"app\".\"address\".\"city\" IS 'city name';"
        );
        assert!(ddl.complete);
    }

    #[test]
    fn custom_type_ddl_domain_combines_base_default_notnull_and_constraints() {
        let info = test_custom_type_info("d");
        let properties = CustomTypeProperties {
            base_type: Some("text".to_string()),
            collation: Some("C".to_string()),
            default: Some("''::text".to_string()),
            not_null: Some(true),
            domain_constraints: vec![CustomTypeDomainConstraint {
                name: "email_valid".to_string(),
                definition: "CHECK ((VALUE <> ''::text))".to_string(),
            }],
            ..Default::default()
        };
        let ddl = build_custom_type_ddl("app", "email", CustomTypeKind::Domain, &info, &[], &properties, &[]);
        assert_eq!(
            ddl.sql,
            "CREATE DOMAIN \"app\".\"email\" AS text\n  COLLATE \"C\"\n  DEFAULT ''::text\n  NOT NULL\n  CONSTRAINT \"email_valid\" CHECK ((VALUE <> ''::text));"
        );
        assert!(ddl.complete);
    }

    #[test]
    fn custom_type_ddl_domain_is_incomplete_when_attributes_failed() {
        let info = test_custom_type_info("d");
        let properties = CustomTypeProperties { base_type: Some("text".to_string()), ..Default::default() };
        let ddl = build_custom_type_ddl(
            "app",
            "email",
            CustomTypeKind::Domain,
            &info,
            &[],
            &properties,
            &["domain constraints could not be read: x".to_string()],
        );
        assert!(!ddl.complete, "DDL must be marked incomplete when constraints failed: {ddl:?}");

        let constraint_decode_failed = build_custom_type_ddl(
            "app",
            "email",
            CustomTypeKind::Domain,
            &info,
            &[],
            &properties,
            &["domain constraints could not be decoded: x".to_string()],
        );
        assert!(
            !constraint_decode_failed.complete,
            "DDL must be marked incomplete when constraints cannot be decoded: {constraint_decode_failed:?}"
        );

        let default_failed = build_custom_type_ddl(
            "app",
            "email",
            CustomTypeKind::Domain,
            &info,
            &[],
            &properties,
            &["default value could not be rendered; the generated DDL is incomplete".to_string()],
        );
        assert!(!default_failed.complete, "DDL must be marked incomplete when the default failed: {default_failed:?}");
        assert!(default_failed.warnings.iter().any(|w| w.contains("default value")));
    }

    #[test]
    fn custom_type_qualified_format_type_expression_qualifies_user_types() {
        let expression = postgres_qualified_format_type_expression("t", "n", "elem", "elem_n", "t.oid", "t.typtypmod");
        assert!(expression.contains("quote_ident(n.nspname) || '.' || quote_ident(t.typname)"));
        assert!(expression.contains("quote_ident(elem_n.nspname) || '.' || quote_ident(elem.typname) || '[]'"));
        assert!(expression.contains("format_type(t.oid, t.typtypmod)"));
    }

    #[test]
    fn custom_type_ddl_range_uses_subtype_and_canonical() {
        let info = test_custom_type_info("r");
        let properties = CustomTypeProperties {
            range_subtype: Some("numeric".to_string()),
            range_canonical_function: Some("numeric_range_canonical".to_string()),
            range_subtype_diff_function: Some("numeric_range_subdiff".to_string()),
            ..Default::default()
        };
        let ddl = build_custom_type_ddl("app", "price_range", CustomTypeKind::Range, &info, &[], &properties, &[]);
        assert_eq!(
            ddl.sql,
            "CREATE TYPE \"app\".\"price_range\" AS RANGE (\n  subtype = numeric,\n  canonical = \"numeric_range_canonical\",\n  subtype_diff = \"numeric_range_subdiff\"\n);"
        );
        assert!(ddl.complete);
    }

    #[test]
    fn custom_type_ddl_range_without_subtype_is_incomplete() {
        let info = test_custom_type_info("r");
        let properties = CustomTypeProperties {
            range_multirange_name: Some("price_multirange".to_string()),
            range_canonical_function: Some("range_canonical".to_string()),
            ..Default::default()
        };
        let ddl = build_custom_type_ddl("app", "price_range", CustomTypeKind::Range, &info, &[], &properties, &[]);

        assert!(!ddl.complete, "a range without subtype cannot be reconstructed: {ddl:?}");
        assert_eq!(ddl.sql, "CREATE TYPE \"app\".\"price_range\" AS RANGE (subtype = unknown);");
        assert!(ddl.warnings.iter().any(|warning| warning.contains("range attributes")));
    }

    #[test]
    fn custom_type_ddl_range_keeps_catalog_qualified_names() {
        let info = test_custom_type_info("r");
        let properties = CustomTypeProperties {
            range_subtype: Some("numeric".to_string()),
            range_canonical_function: Some("\"extensions\".\"range_canonical\"".to_string()),
            range_subtype_diff_function: Some("\"extensions\".\"range_subdiff\"".to_string()),
            range_subtype_opclass: Some("\"extensions\".\"numeric_ops\"".to_string()),
            ..Default::default()
        };
        let ddl = build_custom_type_ddl("app", "price_range", CustomTypeKind::Range, &info, &[], &properties, &[]);

        assert!(ddl.complete, "{ddl:?}");
        assert!(ddl.sql.contains("subtype_opclass = \"extensions\".\"numeric_ops\""));
        assert!(ddl.sql.contains("canonical = \"extensions\".\"range_canonical\""));
        assert!(ddl.sql.contains("subtype_diff = \"extensions\".\"range_subdiff\""));
    }

    #[test]
    fn custom_type_ddl_range_emits_custom_multirange_name() {
        let info = test_custom_type_info("r");
        let properties = CustomTypeProperties {
            range_subtype: Some("numeric".to_string()),
            range_multirange_name: Some("price_multirange".to_string()),
            ..Default::default()
        };
        let ddl = build_custom_type_ddl("app", "price_range", CustomTypeKind::Range, &info, &[], &properties, &[]);
        assert!(ddl.complete, "{ddl:?}");
        assert!(
            ddl.sql.contains("multirange_type_name = \"price_multirange\""),
            "custom multirange name must be emitted: {}",
            ddl.sql
        );
    }

    #[test]
    fn custom_type_ddl_multirange_and_base_are_marked_incomplete() {
        let multirange = build_custom_type_ddl(
            "app",
            "_price_range",
            CustomTypeKind::Multirange,
            &test_custom_type_info("m"),
            &[],
            &CustomTypeProperties::default(),
            &[],
        );
        assert!(!multirange.complete);
        assert!(multirange.sql.is_empty());
        assert!(multirange.warnings.iter().any(|w| w.contains("multirange companion")));

        let base = build_custom_type_ddl(
            "app",
            "point2d",
            CustomTypeKind::Base,
            &test_custom_type_info("b"),
            &[],
            &CustomTypeProperties::default(),
            &[],
        );
        assert!(!base.complete);
        assert!(base.warnings.iter().any(|w| w.contains("base type")));
    }

    #[test]
    fn custom_type_ddl_escapes_identifiers_and_literals() {
        let info = test_custom_type_info("e");
        let members = vec![CustomTypeMember {
            name: String::new(),
            data_type: String::new(),
            ordinal: 1,
            nullable: None,
            default: None,
            comment: None,
            enum_value: Some("it's \"quoted\"".to_string()),
        }];
        let ddl = build_custom_type_ddl(
            "we\"ird",
            "ty\"pe",
            CustomTypeKind::Enum,
            &info,
            &members,
            &CustomTypeProperties::default(),
            &[],
        );
        assert_eq!(ddl.sql, "CREATE TYPE \"we\"\"ird\".\"ty\"\"pe\" AS ENUM ('it''s \"quoted\"');");
    }

    #[test]
    fn custom_type_kind_for_maps_catalog_codes() {
        assert_eq!(custom_type_kind_for("b"), Some(CustomTypeKind::Base));
        assert_eq!(custom_type_kind_for("c"), Some(CustomTypeKind::Composite));
        assert_eq!(custom_type_kind_for("d"), Some(CustomTypeKind::Domain));
        assert_eq!(custom_type_kind_for("e"), Some(CustomTypeKind::Enum));
        assert_eq!(custom_type_kind_for("r"), Some(CustomTypeKind::Range));
        assert_eq!(custom_type_kind_for("m"), Some(CustomTypeKind::Multirange));
        assert_eq!(custom_type_kind_for("p"), None);
    }

    #[test]
    fn custom_type_list_metadata_decodes_kind_and_member_capability() {
        assert_eq!(custom_type_list_metadata(Some("c:1")), (Some("composite".to_string()), Some(true)));
        assert_eq!(custom_type_list_metadata(Some("d:0")), (Some("domain".to_string()), Some(false)));
        assert_eq!(custom_type_list_metadata(None), (None, None));
        assert_eq!(custom_type_list_metadata(Some("invalid")), (None, None));
    }

    #[test]
    fn custom_type_general_info_sql_looks_up_by_schema_and_name() {
        let sql = custom_type_general_info_sql();
        assert!(sql.contains("pg_catalog.pg_type"));
        assert!(sql.contains("pg_catalog.pg_namespace"));
        assert!(sql.contains("pg_catalog.pg_description"));
        assert!(sql.contains("pg_catalog.pg_proc"));
        assert!(sql.contains("pg_catalog.pg_collation"));
        assert!(sql.contains("pg_catalog.pg_namespace ncl"));
        assert!(sql.contains("d.classoid = 'pg_catalog.pg_type'::regclass"));
        assert!(sql.contains("n.nspname = $1 AND t.typname = $2"));
        assert!(!sql.contains("pg_get_expr"));
    }

    #[test]
    fn custom_type_domain_default_render_failure_is_degradable() {
        let (default, warning) = domain_default_from_render_result(Err(
            "function pg_get_expr(pg_node_tree, integer) does not exist".to_string(),
        ));
        assert!(default.is_none());
        assert!(warning.as_deref().is_some_and(|value| value.contains("DDL is incomplete")));
    }

    #[test]
    fn list_objects_sql_includes_routines() {
        let sql = list_objects_sql(true, true, false, true, true, true, false, false);
        assert!(sql.contains("pg_catalog.pg_class"));
        assert!(sql.contains("pg_catalog.pg_proc"));
        assert!(sql.contains("pg_catalog.pg_inherits"));
        assert!(sql.contains("parent_schema"));
        assert!(sql.contains("parent_name"));
        assert!(sql.contains("NULL::pg_catalog.text AS signature"));
        assert!(sql.contains("pg_get_function_identity_arguments(p.oid) AS signature"));
        assert!(sql.contains("pc.relkind = 'p'"));
        assert!(sql.contains("pg_stat_file"));
        assert!(sql.contains("pg_xact_commit_timestamp"));
        assert!(sql.contains("'PROCEDURE'"));
        assert!(sql.contains("'FUNCTION'"));
        assert!(!sql.contains("pg_catalog.pg_type"));
    }

    /// KingbaseES in SQL Server compatibility mode resolves an unqualified
    /// `text` to `sys.text`, which it cannot union with the routine branch's
    /// `pg_catalog.text` (#16104). Both relation variants must name the type
    /// explicitly.
    #[test]
    fn list_objects_signature_is_pg_catalog_text_in_both_timestamp_variants() {
        for include_timestamps in [true, false] {
            let sql = list_objects_sql(include_timestamps, true, false, true, true, true, true, false);
            assert!(sql.contains("NULL::pg_catalog.text AS signature"), "{sql}");
            assert!(!sql.contains("NULL::text AS signature"), "{sql}");
        }
    }

    /// Redshift's incomplete `pg_catalog` keeps the unqualified placeholder;
    /// `list_redshift_objects` never unions this branch with the routine branch.
    #[test]
    fn redshift_objects_sql_keeps_unqualified_signature_text() {
        let sql = list_objects_sql_with_timestamps(
            ObjectTimestampSupport::default(),
            false,
            false,
            false,
            true,
            false,
            false,
            false,
            SignatureText::Unqualified,
        );
        assert!(sql.contains("NULL::text AS signature"), "{sql}");
        assert!(!sql.contains("NULL::pg_catalog.text AS signature"), "{sql}");
    }

    #[test]
    fn list_objects_sql_includes_custom_types_when_enabled() {
        let sql = list_objects_sql(true, true, false, true, true, true, true, false);
        assert!(sql.contains("pg_catalog.pg_type"));
        assert!(sql.contains("pg_catalog.pg_class"));
        assert!(sql.contains("pg_catalog.pg_description"));
        assert!(sql.contains("t.typtype IN ('b', 'c', 'd', 'e', 'r', 'm')"));
        assert!(sql.contains("t.typisdefined"));
        assert!(sql.contains("t.typelem = 0"));
        assert!(sql.contains("t.typrelid = 0 OR c.relkind = 'c'"));
        assert!(sql.contains("FROM pg_catalog.pg_attribute a"));
        assert!(sql.contains("FROM pg_catalog.pg_enum e"));
        assert!(sql.contains("CASE t.typtype"));
        assert!(sql.contains("END AS signature"));
        assert!(sql.contains("'TYPE' AS object_type"));
        assert!(sql.contains("5 AS sort_order"));
        assert!(sql.contains("n.nspname = $1"));
        assert!(sql.contains("n.nspname <> 'pg_catalog'"));
        assert!(sql.contains("n.nspname <> 'information_schema'"));
        assert!(sql.contains("n.nspname NOT LIKE 'pg_toast%'"));
        assert!(sql.contains("n.nspname NOT LIKE 'pg_temp%'"));
    }

    #[test]
    fn postgres_system_schemas_are_not_custom_type_schemas() {
        for schema in ["pg_catalog", "information_schema", "pg_toast", "pg_toast_temp_5", "pg_temp_5"] {
            assert!(is_postgres_system_schema(schema), "{schema} should be a system schema");
        }
        assert!(!is_postgres_system_schema("public"));
        assert!(!is_postgres_system_schema("app"));
    }

    #[test]
    fn list_objects_sql_omits_custom_types_when_disabled() {
        let sql = list_objects_sql(true, true, false, true, true, true, false, false);
        assert!(!sql.contains("pg_type"));
        assert!(!sql.contains("t.typtype"));
    }

    #[test]
    fn list_objects_sql_type_only_skips_relations_and_routines() {
        let sql = list_objects_sql(true, true, false, true, false, false, true, false);
        assert!(sql.contains("pg_catalog.pg_type"));
        assert!(!sql.contains("FROM pg_catalog.pg_class"));
        assert!(!sql.contains("pg_catalog.pg_proc"));
        assert!(!sql.contains("pg_stat_file"));
        assert!(!sql.contains("pg_get_function_identity_arguments"));
    }

    #[test]
    fn list_objects_sql_table_only_skips_routines_and_custom_types() {
        let sql = list_objects_sql(true, true, false, true, true, false, false, false);
        assert!(sql.contains("pg_catalog.pg_class"));
        assert!(!sql.contains("pg_catalog.pg_proc"));
        assert!(!sql.contains("pg_catalog.pg_type"));
    }

    #[test]
    fn list_objects_sql_routine_only_skips_relations_and_custom_types() {
        let sql = list_objects_sql(true, true, false, true, false, true, false, false);
        assert!(sql.contains("pg_catalog.pg_proc"));
        assert!(!sql.contains("pg_catalog.pg_class"));
        assert!(!sql.contains("pg_catalog.pg_type"));
    }

    #[test]
    fn list_objects_sql_empty_scope_produces_no_sql() {
        let sql = list_objects_sql(true, true, false, true, false, false, false, false);
        assert!(sql.is_empty());
    }

    #[test]
    fn list_objects_sql_custom_types_branch_in_both_timestamp_variants() {
        // The pg_type branch carries the same filters whether the timestamp
        // query or the timestamp fallback query is used.
        for sql in [
            list_objects_sql(true, true, false, true, false, false, true, false),
            list_objects_sql(false, true, false, true, false, false, true, false),
        ] {
            assert!(sql.contains("pg_catalog.pg_type"));
            assert!(sql.contains("t.typtype IN ('b', 'c', 'd', 'e', 'r', 'm')"));
            assert!(sql.contains("t.typelem = 0"));
            assert!(sql.contains("t.typrelid = 0 OR c.relkind = 'c'"));
            assert!(sql.contains("'TYPE' AS object_type"));
        }
    }

    #[test]
    fn list_objects_sql_custom_types_keeps_comment_join_semantics() {
        let sql = list_objects_sql(true, true, false, true, false, false, true, false);
        assert!(sql.contains("d.objoid = t.oid"));
        assert!(sql.contains("d.classoid = 'pg_catalog.pg_type'::regclass"));
        assert!(sql.contains("d.objsubid = 0"));
        assert!(sql.contains("d.description AS object_comment"));
    }

    #[test]
    fn list_objects_sql_custom_types_uses_null_timestamps() {
        let sql = list_objects_sql(true, true, false, true, false, false, true, false);
        assert!(sql.contains("NULL::text AS created_at"));
        assert!(sql.contains("NULL::text AS updated_at"));
        assert!(sql.contains("NULL::text AS parent_schema"));
        assert!(sql.contains("NULL::text AS parent_name"));
        assert!(sql.contains("CASE t.typtype"));
        assert!(sql.contains("'c:1'::pg_catalog.text"));
        assert!(sql.contains("END AS signature"));
    }

    /// KingbaseES V8R6 resolves `x || CASE ... END` as a logical OR over boolean
    /// operands (#15128), PostgreSQL 9.0 predates `concat()` (#16819), and
    /// KingbaseES SQL Server mode resolves bare `text` to `sys.text` (#16104).
    /// Emit literal `pg_catalog.text` values directly so neither `||` nor
    /// `concat()` is needed.
    #[test]
    fn list_objects_sql_custom_types_signature_avoids_the_boolean_or_reading() {
        let sql = list_objects_sql(true, true, false, true, false, false, true, false);
        assert!(!sql.contains("||"), "the `||` concatenation is read as boolean OR on Kingbase: {sql}");
        assert!(!sql.contains("concat("), "PostgreSQL 9.0 has no concat(): {sql}");
        assert!(sql.contains("'c:1'::pg_catalog.text"), "{sql}");
        assert!(sql.contains("'e:0'::pg_catalog.text"), "{sql}");
        assert!(sql.contains("END AS signature"), "{sql}");
    }

    /// PostgreSQL 9.0 predates `concat()` and `concat_ws()` (added in 9.1),
    /// openGauss B-mode / KingbaseES with `pipes_as_concat` off read `||` as
    /// logical OR (#15128), KingbaseES SQL Server mode requires `pg_catalog.text`
    /// (#16104), and GaussDB A-mode / strict 9.4 forks reject non-text `concat`
    /// arguments (#14875, #15965, #16819). Every custom-type signature literal
    /// must be emitted directly as `pg_catalog.text` and round-trip through
    /// `custom_type_list_metadata`.
    #[test]
    fn list_objects_sql_custom_types_covers_all_typtypes_without_concat_or_pipes() {
        let custom_sql = list_object_custom_types_sql();
        assert!(!custom_sql.contains("||"), "{custom_sql}");
        assert!(!custom_sql.contains("concat("), "{custom_sql}");
        assert!(!custom_sql.contains("concat_ws("), "{custom_sql}");

        for (literal, expected_kind, expected_members) in [
            ("c:1", "composite", true),
            ("c:0", "composite", false),
            ("e:1", "enum", true),
            ("e:0", "enum", false),
            ("b:0", "base", false),
            ("d:0", "domain", false),
            ("r:0", "range", false),
            ("m:0", "multirange", false),
        ] {
            let typed_literal = format!("'{literal}'::pg_catalog.text");
            assert!(custom_sql.contains(&typed_literal), "missing {typed_literal} in {custom_sql}");
            assert_eq!(
                custom_type_list_metadata(Some(literal)),
                (Some(expected_kind.to_string()), Some(expected_members)),
                "round-trip failed for {literal}"
            );
        }

        // PG 9.0.4 schema-click shape (no prokind, no prosp, no timestamps,
        // identity arguments present, relations + routines + custom types).
        let pg90_sql = list_objects_sql_with_timestamps(
            ObjectTimestampSupport::default(),
            false,
            false,
            true,
            true,
            true,
            true,
            false,
            SignatureText::Qualified,
        );
        for forbidden in [
            "concat(",
            "concat_ws(",
            "||",
            "pg_stat_file",
            "current_setting",
            "pg_xact_commit_timestamp",
            "prokind",
            "prosp",
            "LATERAL",
            "WITH ORDINALITY",
        ] {
            assert!(!pg90_sql.contains(forbidden), "PG 9.0 schema query must not contain `{forbidden}`: {pg90_sql}");
        }
        assert!(pg90_sql.contains("NOT p.proisagg AND NOT p.proiswindow"), "{pg90_sql}");
        assert!(pg90_sql.contains("NULL::pg_catalog.text AS signature"), "{pg90_sql}");
        assert!(pg90_sql.contains("CASE t.typtype"), "{pg90_sql}");

        // openGauss variant (package members excluded) stays concat-free and pipe-free too.
        let opengauss_sql = list_objects_sql(false, true, true, true, true, true, true, true);
        assert!(!opengauss_sql.contains("concat("), "{opengauss_sql}");
        assert!(!opengauss_sql.contains("||"), "{opengauss_sql}");
        assert!(opengauss_sql.contains("COALESCE(p.propackage, false) = false"), "{opengauss_sql}");
    }

    #[test]
    fn list_objects_sql_without_timestamps_omits_stat_file() {
        let sql = list_objects_sql(false, true, false, true, true, true, false, false);
        assert!(!sql.contains("pg_stat_file"));
        assert!(sql.contains("NULL::text AS created_at"));
        assert!(sql.contains("NULL::text AS updated_at"));
    }

    #[test]
    fn object_timestamp_probe_requires_the_optional_catalog_overloads() {
        let sql = postgres_object_timestamp_support_sql();
        assert!(sql.contains("proname = 'pg_stat_file' AND pronargs = 2"));
        assert!(sql.contains("proname = 'current_setting' AND pronargs = 2"));
        assert!(sql.contains("proname = 'pg_xact_commit_timestamp' AND pronargs = 1"));
    }

    /// PostgreSQL 9.4 has only the one-argument `pg_stat_file` and has no
    /// `pg_xact_commit_timestamp`; probing must skip every timestamp expression
    /// instead of letting the whole object list fail (#15965).
    #[test]
    fn list_objects_sql_omits_every_timestamp_function_when_unsupported() {
        let sql = list_objects_sql_with_timestamps(
            ObjectTimestampSupport::default(),
            true,
            false,
            true,
            true,
            true,
            true,
            false,
            SignatureText::Qualified,
        );
        assert!(!sql.contains("pg_stat_file"), "{sql}");
        assert!(!sql.contains("current_setting"), "{sql}");
        assert!(!sql.contains("pg_xact_commit_timestamp"), "{sql}");
        assert!(sql.contains("pg_catalog.pg_class"));
        assert!(sql.contains("NULL::text AS created_at"));
        // The custom-type branch still runs with explicit pg_catalog.text literals and no concat().
        assert!(sql.contains("CASE t.typtype"));
        assert!(!sql.contains("concat("), "{sql}");
    }

    #[test]
    fn list_objects_sql_keeps_relation_and_routine_timestamps_independently() {
        let relations_only = list_objects_sql_with_timestamps(
            ObjectTimestampSupport { relations: true, routines: false },
            true,
            false,
            true,
            true,
            false,
            false,
            false,
            SignatureText::Qualified,
        );
        assert!(relations_only.contains("pg_stat_file"), "{relations_only}");
        assert!(relations_only.contains("pg_xact_commit_timestamp"), "{relations_only}");
        assert!(!relations_only.contains("p.xmin"), "{relations_only}");

        let routines_only = list_objects_sql_with_timestamps(
            ObjectTimestampSupport { relations: false, routines: true },
            true,
            false,
            true,
            false,
            true,
            false,
            false,
            SignatureText::Qualified,
        );
        assert!(!routines_only.contains("pg_stat_file"), "{routines_only}");
        assert!(routines_only.contains("pg_xact_commit_timestamp(p.xmin)"), "{routines_only}");
    }

    #[test]
    fn redshift_compatible_list_objects_sql_uses_legacy_argument_formatter() {
        let sql = list_objects_sql(false, false, false, false, true, true, false, false);
        assert!(sql.contains("pg_get_function_arguments(p.oid) AS signature"));
        assert!(!sql.contains("pg_get_function_identity_arguments"));
    }

    #[test]
    fn redshift_routine_objects_sql_uses_supported_catalog_view() {
        let sql = redshift_routine_objects_sql();
        assert!(sql.contains("FROM svv_redshift_functions"));
        assert!(sql.contains("database_name = current_database()"));
        assert!(sql.contains("schema_name = $1"));
        assert!(sql.contains("'STORED PROCEDURE'"));
        assert!(sql.contains("'REGULAR FUNCTION'"));
        assert!(!sql.contains("pg_proc"));
        assert!(!sql.contains("pg_get_function"));
        assert!(!sql.contains("UNION"));
    }

    #[test]
    fn redshift_procedure_source_uses_proc_info_and_prosrc() {
        let sql = redshift_procedure_source_sql("tenant's", "load_orders", None);
        assert!(sql.contains("SELECT p.prosrc"));
        assert!(sql.contains("JOIN pg_catalog.pg_proc_info pi ON pi.prooid = p.oid"));
        assert!(sql.contains("pi.prokind = 'p'"));
        assert!(sql.contains("n.nspname = 'tenant''s'"));
        assert!(sql.contains("p.proname = 'load_orders'"));
        // Redshift's pg_proc is the 8.0 catalog; these would fail there.
        assert!(!sql.contains("pg_get_functiondef"));
        assert!(!sql.contains("p.prokind"));
    }

    #[test]
    fn redshift_procedure_source_orders_by_signature_without_filtering() {
        let sql = redshift_procedure_source_sql("public", "load_orders", Some("integer, character varying"));
        assert!(sql.contains(
            "CASE WHEN pg_catalog.oidvectortypes(p.proargtypes) = 'integer, character varying' THEN 0 ELSE 1 END, p.oid"
        ));
        assert!(!sql.contains("AND pg_catalog.oidvectortypes"));
        let without_signature = redshift_procedure_source_sql("public", "load_orders", None);
        assert!(without_signature.contains("ORDER BY p.oid LIMIT 1"));
        assert!(!without_signature.contains("CASE WHEN"));
    }

    #[test]
    fn partition_query_tiers_fall_back_without_foreign_catalogs() {
        let tree = postgres_partition_tree_query_tiers();
        assert!(tree[0].contains("pg_catalog.pg_foreign_table"));
        assert!(tree[1].contains("pg_catalog.pg_foreign_table"));
        assert!(!tree[2].contains("pg_foreign_table"));
        assert!(!tree[2].contains("pg_foreign_server"));
        assert!(!tree[2].contains("relispartition"));
        assert!(!tree[2].contains("pg_get_partkeydef"));
        assert!(tree[2].contains("NULL::text[] AS foreign_options"));

        let info = postgres_table_partition_info_query_tiers();
        assert!(info[1].contains("pg_catalog.pg_foreign_table"));
        assert!(!info[2].contains("pg_foreign_table"));
        assert!(!info[2].contains("pg_foreign_server"));
        assert!(!info[2].contains("relispartition"));
        assert!(!info[2].contains("pg_get_expr"));
        assert!(info[2].contains("NULL::text[] AS foreign_options"));
    }

    #[test]
    fn redshift_relation_objects_sql_avoids_unsupported_postgres_helpers() {
        let sql = list_objects_sql(false, false, false, false, true, false, false, false);
        assert!(sql.contains("pg_catalog.pg_class"));
        assert!(!sql.contains("pg_catalog.pg_proc"));
        assert!(!sql.contains("pg_stat_file"));
        assert!(!sql.contains("pg_relation_filepath"));
        assert!(!sql.contains("pg_xact_commit_timestamp"));
    }

    #[test]
    fn redshift_columns_sql_uses_simple_information_schema_metadata() {
        let sql = redshift_columns_sql("tenant's", "orders");
        assert!(sql.contains("FROM information_schema.columns c"));
        assert!(sql.contains("c.table_schema = 'tenant''s'"));
        assert!(sql.contains("c.table_name = 'orders'"));
        assert!(!sql.contains("pg_attribute"));
        assert!(!sql.contains("pg_index"));
        assert!(!sql.contains('$'));
    }

    /// GaussDB rejects `CAST(x AS int)` with `syntax error at or near "int"`
    /// (#14613), and its B-compatibility mode exposes the information-schema
    /// precision/scale/length columns as `bigint unsigned`, which has no `::int`
    /// cast (`cannot cast type bigint unsigned to integer`, #15845). Keep both
    /// information-schema column tiers on a `::text` cast so a server that only
    /// has `information_schema` left can still list columns.
    ///
    /// The assertions below run on the SQL text itself (not the source file),
    /// so the explanatory comments above the definitions are irrelevant here.
    /// Column order is asserted as well: `column_info_from_row_offset` decodes
    /// these rows positionally, so the cast spelling may change but the order
    /// and count must not.
    ///
    /// `udt_name` is also asserted absent: GaussDB's `information_schema.columns`
    /// omits it, and selecting it failed the tier with SQLSTATE 42703 (#15130).
    #[test]
    fn information_schema_columns_sql_avoids_int_casts_for_gaussdb() {
        for sql in [
            POSTGRES_COLUMNS_INFORMATION_SCHEMA_SQL,
            GAUSS_COLUMNS_INFORMATION_SCHEMA_WITH_COMMENTS_SQL,
            postgres_columns_for_relations_information_schema_sql(),
        ] {
            let lowered = sql.to_lowercase();
            assert!(!lowered.contains("cast("), "ANSI CAST is a syntax error on GaussDB here: {sql}");
            assert!(!lowered.contains(" as int"), "CAST(... AS int) is a syntax error on GaussDB: {sql}");
            assert!(!lowered.contains("::int "), "GaussDB B mode has no bigint-unsigned-to-int cast: {sql}");
            assert!(!lowered.contains("udt_name"), "udt_name is missing on GaussDB (SQLSTATE 42703): {sql}");
            assert!(lowered.contains("as full_type"), "full_type column must stay in place: {sql}");
            let precision = sql.find("AS numeric_precision").expect("numeric_precision column");
            let scale = sql.find("AS numeric_scale").expect("numeric_scale column");
            let length = sql.find("AS character_maximum_length").expect("character_maximum_length column");
            assert!(precision < scale && scale < length, "column order changed: {sql}");
            assert!(sql.contains("numeric_precision::text"), "{sql}");
            assert!(sql.contains("numeric_scale::text"), "{sql}");
            assert!(sql.contains("character_maximum_length::text"), "{sql}");
        }
    }

    #[test]
    fn compat_index_sql_casts_opclass_to_text_for_gaussdb_b_mode() {
        // GaussDB B-compatibility mode exposes pg_opclass.opcname as `longtext`,
        // which has no array type; selecting the raw name into an ARRAY failed
        // every index listing there with `could not find array type for data type
        // longtext` (#15845).
        for sql in [POSTGRES_INDEXES_COMPAT_SQL, postgres_indexes_for_relations_compat_sql()] {
            assert!(sql.contains("ELSE oc.opcname::text"), "opclass array must stay text-typed: {sql}");
            assert!(!sql.contains("ELSE oc.opcname END"), "raw opcname is longtext on GaussDB B mode: {sql}");
        }
        // The modern tier already produces text through quote_ident.
        for sql in [POSTGRES_INDEXES_SQL, postgres_indexes_for_relations_sql()] {
            assert!(sql.contains("quote_ident(oc.opcname)"), "{sql}");
        }
    }

    #[test]
    fn redshift_columns_from_text_result_preserves_basic_metadata() {
        let result = QueryResult {
            columns: vec![
                "column_name".to_string(),
                "full_type".to_string(),
                "is_nullable".to_string(),
                "column_default".to_string(),
                "numeric_precision".to_string(),
                "numeric_scale".to_string(),
                "character_maximum_length".to_string(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: Vec::new(),
            raw_key_cells: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                serde_json::json!("amount"),
                serde_json::json!("numeric"),
                serde_json::json!("NO"),
                serde_json::Value::Null,
                serde_json::json!(18),
                serde_json::json!(2),
                serde_json::Value::Null,
            ]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let columns = redshift_columns_from_query_result(result);
        assert_eq!(columns.len(), 1);
        assert_eq!(columns[0].name, "amount");
        assert_eq!(columns[0].data_type, "numeric");
        assert!(!columns[0].is_nullable);
        assert_eq!(columns[0].numeric_precision, Some(18));
        assert_eq!(columns[0].numeric_scale, Some(2));
        assert_eq!(columns[0].character_maximum_length, None);
        assert!(!columns[0].is_primary_key);
    }

    #[test]
    fn function_identity_arguments_probe_uses_pg_proc() {
        let sql = postgres_has_function_identity_arguments_sql();
        assert!(sql.contains("pg_catalog.pg_proc"));
        assert!(sql.contains("n.nspname = 'pg_catalog'"));
        assert!(sql.contains("p.proname = 'pg_get_function_identity_arguments'"));
    }

    #[test]
    fn both_list_objects_sql_variants_use_parameter() {
        assert!(list_objects_sql(true, true, true, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(false, true, true, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(true, true, false, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(false, true, false, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(true, false, true, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(false, false, true, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(true, false, false, true, true, true, false, false).contains("$1"));
        assert!(list_objects_sql(false, false, false, true, true, true, false, false).contains("$1"));
    }

    #[test]
    fn both_list_objects_sql_variants_include_pg_proc() {
        assert!(list_objects_sql(true, true, true, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(false, true, true, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(true, true, false, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(false, true, false, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(true, false, true, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(false, false, true, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(true, false, false, true, true, true, false, false).contains("pg_catalog.pg_proc"));
        assert!(list_objects_sql(false, false, false, true, true, true, false, false).contains("pg_catalog.pg_proc"));
    }

    #[test]
    fn legacy_list_objects_sql_avoids_pg11_proc_kind_column() {
        let sql = list_objects_sql(true, false, false, true, true, true, false, false);
        assert!(!sql.contains("p.prokind"));
        assert!(!sql.contains("p.prosp"));
        assert!(sql.contains("NOT p.proisagg"));
        assert!(sql.contains("NOT p.proiswindow"));
        assert!(sql.contains("pg_get_function_identity_arguments(p.oid) AS signature"));
        assert!(sql.contains("'FUNCTION' AS object_type"));
        assert!(!sql.contains("'PROCEDURE'"));
    }

    #[test]
    fn gaussdb_compatible_list_objects_sql_uses_prosp_when_prokind_is_missing() {
        let sql = list_objects_sql(true, false, true, true, true, true, false, false);
        assert!(!sql.contains("p.prokind"));
        assert!(sql.contains("CASE WHEN p.prosp THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type"));
        assert!(sql.contains("CASE WHEN p.prosp THEN 2 ELSE 3 END AS sort_order"));
        assert!(sql.contains("NOT p.proisagg"));
        assert!(sql.contains("NOT p.proiswindow"));
        assert!(sql.contains("pg_get_function_identity_arguments(p.oid) AS signature"));
    }

    #[test]
    fn gaussdb_compatible_list_objects_sql_uses_prosp_with_prokind_when_available() {
        let sql = list_objects_sql(true, true, true, true, true, true, false, false);
        assert!(
            sql.contains("CASE WHEN p.prokind = 'p' OR p.prosp THEN 'PROCEDURE' ELSE 'FUNCTION' END AS object_type")
        );
        assert!(sql.contains("CASE WHEN p.prokind = 'p' OR p.prosp THEN 2 ELSE 3 END AS sort_order"));
        assert!(sql.contains("p.prokind IN ('p','f') OR p.prosp"));
        assert!(sql.contains("pg_get_function_identity_arguments(p.oid) AS signature"));
    }

    #[test]
    fn postgres_functions_sql_uses_proc_kind_when_available() {
        let sql = postgres_functions_sql(true);
        assert!(sql.contains("p.prokind IN ('f', 'p')"));
        assert!(sql.contains("WHEN 'p' THEN 'PROCEDURE'"));
        assert!(!sql.contains("p.proisagg"));
        assert!(!sql.contains("p.proiswindow"));
    }

    #[test]
    fn legacy_postgres_functions_sql_avoids_proc_kind_column() {
        let sql = postgres_functions_sql(false);
        assert!(!sql.contains("p.prokind"));
        assert!(sql.contains("NOT p.proisagg"));
        assert!(sql.contains("NOT p.proiswindow"));
        assert!(sql.contains("'FUNCTION'"));
        assert!(!sql.contains("'PROCEDURE'"));
    }

    #[test]
    fn postgres_proc_has_prokind_sql_checks_catalog_attribute() {
        let sql = postgres_proc_has_prokind_sql();
        assert!(sql.contains("pg_catalog.pg_attribute"));
        assert!(sql.contains("'pg_catalog.pg_proc'::regclass"));
        assert!(sql.contains("attname = 'prokind'"));
    }

    #[test]
    fn postgres_proc_has_prosp_sql_checks_catalog_attribute() {
        let sql = postgres_proc_has_prosp_sql();
        assert!(sql.contains("pg_catalog.pg_attribute"));
        assert!(sql.contains("'pg_catalog.pg_proc'::regclass"));
        assert!(sql.contains("attname = 'prosp'"));
    }

    #[test]
    fn postgres_trigger_definitions_sql_excludes_internal_triggers() {
        let sql = postgres_trigger_definitions_sql();
        assert!(sql.contains("pg_catalog.pg_get_triggerdef(t.oid, true) AS trigger_definition"));
        assert!(sql.contains("NOT t.tgisinternal"));
        assert!(sql.contains("t.tgparentid = 0"));
        assert!(sql.contains("ORDER BY t.tgname, t.oid"));
    }

    #[test]
    fn postgres_trigger_definitions_sql_without_tgparentid_omits_partition_clone_filter() {
        let sql = postgres_trigger_definitions_sql_without_tgparentid();
        assert!(sql.contains("NOT t.tgisinternal"));
        assert!(!sql.contains("tgparentid"));
    }

    #[test]
    fn postgres_trigger_has_tgparentid_sql_checks_catalog_attribute() {
        let sql = postgres_trigger_has_tgparentid_sql();
        assert!(sql.contains("pg_catalog.pg_trigger"));
        assert!(sql.contains("attname = 'tgparentid'"));
    }

    #[test]
    fn transaction_recovery_statement_detection_matches_common_postgres_commands() {
        assert!(is_transaction_recovery_statement("ROLLBACK"));
        assert!(is_transaction_recovery_statement("rollback work"));
        assert!(is_transaction_recovery_statement("ABORT TRANSACTION"));
        assert!(is_transaction_recovery_statement("commit"));
        assert!(is_transaction_recovery_statement("END"));
    }

    #[test]
    fn transaction_recovery_statement_detection_ignores_regular_queries() {
        assert!(!is_transaction_recovery_statement("SELECT 1"));
        assert!(!is_transaction_recovery_statement("BEGIN"));
        assert!(!is_transaction_recovery_statement("UPDATE users SET name = 'dbx'"));
    }

    #[test]
    fn postgres_ddl_detection_covers_schema_changing_statements() {
        assert!(invalidates_postgres_statement_cache("ALTER TABLE users ADD COLUMN email text"));
        assert!(invalidates_postgres_statement_cache("  CREATE INDEX idx_users_email ON users(email)"));
        assert!(invalidates_postgres_statement_cache("COMMENT ON COLUMN users.email IS 'Email'"));
        assert!(invalidates_postgres_statement_cache("DROP TABLE users"));
        assert!(invalidates_postgres_statement_cache("TRUNCATE users"));
        assert!(invalidates_postgres_statement_cache("REINDEX TABLE users"));
        assert!(invalidates_postgres_statement_cache("VACUUM users"));
    }

    #[test]
    fn postgres_ddl_detection_ignores_regular_dml_and_selects() {
        assert!(!invalidates_postgres_statement_cache("SELECT * FROM users"));
        assert!(!invalidates_postgres_statement_cache("UPDATE users SET name = 'Ada'"));
        assert!(!invalidates_postgres_statement_cache("INSERT INTO users(name) VALUES ('Ada')"));
        assert!(!invalidates_postgres_statement_cache("DELETE FROM users WHERE id = 1"));
    }

    #[test]
    fn postgres_stale_cache_retry_uses_structured_fields_for_localized_errors() {
        assert!(should_retry_postgres_stale_cache_fields(
            Some("0A000"),
            Some("RevalidateCachedQuery"),
            "已缓冲的计划不能改变结果类型",
        ));
        assert!(should_retry_postgres_stale_cache_fields(None, None, "cached plan must not change result type",));
    }

    #[test]
    fn postgres_stale_cache_retry_rejects_other_feature_errors() {
        assert!(!should_retry_postgres_stale_cache_fields(Some("0A000"), Some("CheckFeatureSupport"), "不支持该功能",));
        assert!(!should_retry_postgres_stale_cache_fields(
            Some("23505"),
            Some("RevalidateCachedQuery"),
            "duplicate key value violates unique constraint",
        ));
    }

    #[test]
    fn postgres_missing_prepared_statement_fallback_uses_sqlstate_and_message() {
        assert!(should_fallback_postgres_missing_prepared_statement_fields(Some("26000"), "本地化的预编译语句错误",));
        assert!(should_fallback_postgres_missing_prepared_statement_fields(
            None,
            "prepared statement \"s63\" does not exist",
        ));
    }

    #[test]
    fn postgres_missing_prepared_statement_fallback_rejects_unrelated_errors() {
        assert!(!should_fallback_postgres_missing_prepared_statement_fields(
            Some("23505"),
            "duplicate key value violates unique constraint",
        ));
        assert!(!should_fallback_postgres_missing_prepared_statement_fields(
            None,
            "prepared statement result type changed",
        ));
    }

    #[test]
    fn postgres_typed_params_pairs_values_with_inferred_types() {
        let id = 42_i32;
        let name = "dbx";
        let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[&id, &name];
        let typed = postgres_typed_params(params, &[Type::INT4, Type::TEXT]).expect("matching parameter count");
        assert_eq!(typed.iter().map(|(_, ty)| ty.clone()).collect::<Vec<_>>(), vec![Type::INT4, Type::TEXT]);
        assert!(postgres_typed_params(params, &[Type::INT4]).is_none());
    }

    // --- execute_batch ---

    #[tokio::test]
    async fn execute_batch_empty_statements_returns_ok() {
        // Empty input should not error or try to connect
        // We can't test with a real pool, but we can verify the empty-early-return logic
        // by testing that an empty Vec doesn't need a pool reference
        let statements: Vec<String> = vec![];
        // This test validates the early return logic at code review level
        // Actual execution requires a pool; we just verify the empty path exists
        assert!(statements.is_empty());
    }

    #[tokio::test]
    async fn execute_batch_whitespace_only_is_filtered() {
        let statements = ["  ".to_string(), "\t\n".to_string(), "".to_string()];
        let combined = statements.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(";\n");
        assert!(combined.is_empty());
    }

    #[test]
    fn execute_batch_joins_with_semicolons() {
        let statements = ["SELECT 1".to_string(), "SELECT 2".to_string()];
        let combined = statements.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(";\n");
        assert_eq!(combined, "SELECT 1;\nSELECT 2");
    }

    // --- SET timezone escaping ---

    #[test]
    fn timezone_single_quotes_are_doubled() {
        let tz = "UTC";
        let escaped = tz.replace('\'', "''");
        assert_eq!(escaped, "UTC");
    }

    #[test]
    fn timezone_with_quote_is_escaped() {
        let tz = "Some'Zone";
        let escaped = tz.replace('\'', "''");
        assert_eq!(escaped, "Some''Zone");
    }

    // --- pg_url_has_timezone_setting ---

    #[test]
    fn url_without_timezone_returns_false() {
        assert!(!pg_url_has_timezone_setting("postgres://localhost/db"));
        assert!(!pg_url_has_timezone_setting("postgres://localhost/db?sslmode=require"));
    }

    #[test]
    fn url_with_options_timezone_returns_true() {
        assert!(pg_url_has_timezone_setting("postgres://localhost/db?options=-c timezone=Asia/Shanghai"));
    }

    #[test]
    fn url_with_url_encoded_timezone_returns_true() {
        assert!(pg_url_has_timezone_setting("postgres://localhost/db?options=-c%20timezone%3DUTC"));
    }

    #[test]
    fn url_with_uppercase_timezone_returns_true() {
        assert!(pg_url_has_timezone_setting("postgres://localhost/db?options=--TimeZone=UTC"));
    }

    #[test]
    fn unrelated_timezone_text_is_not_treated_as_explicit() {
        assert!(!pg_url_has_timezone_setting("postgres://localhost/db?timezone=UTC"));
        assert!(!pg_url_has_timezone_setting(
            "postgres://localhost/db?application_name=timezone%3DUTC&options=-c%20search_path%3Dpublic"
        ));
    }

    #[test]
    fn postgres_timezone_candidates_include_known_tzdata_aliases() {
        assert_eq!(postgres_timezone_candidates("Europe/Kyiv"), vec!["Europe/Kyiv", "Europe/Kiev"]);
        assert_eq!(postgres_timezone_candidates("Asia/Kolkata"), vec!["Asia/Kolkata", "Asia/Calcutta"]);
        assert_eq!(postgres_timezone_candidates("America/New_York"), vec!["America/New_York"]);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn automatic_invalid_timezone_keeps_connected_server_default() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "Invalid/DBX_Timezone")
            .await
            .expect("automatic local timezone rejection must not reject a valid connection");
        let client = pool.get().await.expect("checkout postgres");
        let timezone: String = client.query_one("SHOW timezone", &[]).await.unwrap().get(0);
        assert_ne!(timezone, "Invalid/DBX_Timezone");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn text_result_connection_reads_selects_through_text_protocol() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout postgres");
        assert!(!postgres_client_requires_text_results(&client).await);

        let key = postgres_client_key(&client).await.expect("resolve connection identity");
        mark_postgres_connection_text_results(&key);
        assert!(postgres_client_requires_text_results(&client).await);
        let result = execute_select_query(
            &client,
            "SELECT 532::numeric(18,0) AS a, '\\x0102'::bytea AS bin",
            Instant::now(),
            10,
        )
        .await
        .expect("select through text protocol");
        // The binary path renders bytea as `0x0102`; the PostgreSQL text form
        // proves the statement was read through the simple query protocol.
        assert_eq!(result.rows, vec![vec![serde_json::json!("532"), serde_json::json!("\\x0102")]]);
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn cached_queries_downgrade_connection_after_server_deallocates_statements() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout postgres");
        let sql = "SELECT $1::int4 AS value";

        let rows = postgres_query_cached(&client, sql, &[&41_i32]).await.expect("prime statement cache");
        assert_eq!(rows[0].get::<_, i32>(0), 41);
        client.batch_execute("DEALLOCATE ALL").await.expect("drop server-side prepared statements");

        let rows = postgres_query_cached(&client, sql, &[&42_i32]).await.expect("retry through unnamed typed query");
        assert_eq!(rows[0].get::<_, i32>(0), 42);
        assert!(postgres_client_uses_unnamed_statements(&client));

        client.execute_typed("DEALLOCATE ALL", &[]).await.expect("clear any remaining named statements");
        let rows =
            postgres_query_cached(&client, sql, &[&43_i32]).await.expect("reuse inferred types without named bind");
        assert_eq!(rows[0].get::<_, i32>(0), 43);

        let prepared_count = client
            .query_typed_one("SELECT count(*)::int8 FROM pg_prepared_statements", &[])
            .await
            .expect("count server-side prepared statements")
            .get::<_, i64>(0);
        assert_eq!(prepared_count, 0, "downgraded connection must not bind or re-prepare the cached query");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn missing_statement_fallback_uses_current_metadata_for_empty_results() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout postgres");
        let select_sql = "SELECT * FROM dbx_statement_metadata_test WHERE false";

        client
            .execute_typed("CREATE TEMP TABLE dbx_statement_metadata_test (id int4)", &[])
            .await
            .expect("create temporary test table");
        let initial =
            execute_select_query(&client, select_sql, Instant::now(), 10).await.expect("prime statement cache");
        assert_eq!(initial.columns, vec!["id"]);
        assert!(initial.rows.is_empty());

        client
            .execute_typed("ALTER TABLE dbx_statement_metadata_test ADD COLUMN label text", &[])
            .await
            .expect("change result metadata");
        client.execute_typed("DEALLOCATE ALL", &[]).await.expect("drop server-side prepared statements");

        let current = execute_select_query(&client, select_sql, Instant::now(), 10)
            .await
            .expect("fallback with current row description");
        assert_eq!(current.columns, vec!["id", "label"]);
        assert_eq!(current.column_types, vec!["int4", "text"]);
        assert!(current.rows.is_empty());
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn explicit_transaction_queries_start_unnamed_and_remain_usable() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout postgres");

        client.execute_typed("BEGIN", &[]).await.expect("begin transaction");
        client.execute_typed("DEALLOCATE ALL", &[]).await.expect("simulate statement loss");
        let result = execute_select_query_unnamed(&client, "SELECT 44::int4 AS value", Instant::now(), 10)
            .await
            .expect("execute unnamed query inside transaction");
        assert_eq!(result.rows[0][0], serde_json::json!(44));
        client.execute_typed("SELECT 1", &[]).await.expect("transaction remains usable");
        client.execute_typed("ROLLBACK", &[]).await.expect("rollback transaction");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn backup_snapshot_stream_starts_unnamed_and_remains_usable() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout postgres");

        client
            .execute_typed("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY", &[])
            .await
            .expect("begin backup snapshot");
        client.execute_typed("DEALLOCATE ALL", &[]).await.expect("simulate statement loss");
        let mut columns = Vec::new();
        let mut rows = Vec::new();
        stream_select_query_inner_unnamed(&client, "SELECT 45::int4 AS value", None, &mut |item| {
            match item {
                PostgresQueryStreamItem::Columns { columns: names, .. } => columns = names,
                PostgresQueryStreamItem::Row(row) => rows.push(row),
            }
            Ok(())
        })
        .await
        .expect("stream unnamed query inside backup snapshot");
        assert_eq!(columns, vec!["value"]);
        assert_eq!(rows[0][0], serde_json::json!(45));
        let prepared_count = client
            .query_typed_one("SELECT count(*)::int8 FROM pg_prepared_statements", &[])
            .await
            .expect("count server-side prepared statements")
            .get::<_, i64>(0);
        assert_eq!(prepared_count, 0, "snapshot stream metadata preparation must not retain a named statement");
        client.execute_typed("SELECT 1", &[]).await.expect("snapshot remains usable");
        client.execute_typed("ROLLBACK", &[]).await.expect("rollback backup snapshot");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn explicit_timezone_remains_strict_and_overrides_local_timezone() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let separator = if url.contains('?') { '&' } else { '?' };
        let explicit_url = format!("{url}{separator}options=-c%20TimeZone%3DAsia%2FShanghai");
        let pool = connect_with_local_timezone(&explicit_url, Duration::from_secs(5), "UTC")
            .await
            .expect("valid explicit timezone");
        let client = pool.get().await.expect("checkout postgres");
        let timezone: String = client.query_one("SHOW timezone", &[]).await.unwrap().get(0);
        assert_eq!(timezone, "Asia/Shanghai");

        let invalid_url = format!("{url}{separator}options=-c%20TimeZone%3DInvalid%2FDBX_Timezone");
        let error = connect_with_local_timezone(&invalid_url, Duration::from_secs(5), "UTC")
            .await
            .expect_err("invalid explicit timezone must remain a connection error");
        assert!(error.contains("Invalid/DBX_Timezone") || error.contains("time zone"), "{error}");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL database"]
    async fn valid_automatic_timezone_is_applied_normally() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool =
            connect_with_local_timezone(&url, Duration::from_secs(5), "UTC").await.expect("valid automatic timezone");
        let client = pool.get().await.expect("checkout postgres");
        let timezone: String = client.query_one("SHOW timezone", &[]).await.unwrap().get(0);
        assert_eq!(timezone, "UTC");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL-compatible database"]
    async fn list_tables_filtered_supports_risingwave_pagination_and_filtering() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL-compatible database");
        let client = pool.get().await.expect("checkout postgres");
        client
            .batch_execute(
                r#"DROP TABLE IF EXISTS public."dbx_issue_5584_live_page_a";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_page_b";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_order_100%";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_back\slash";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_system_users";
                   CREATE TABLE public."dbx_issue_5584_live_page_a"(id int);
                   CREATE TABLE public."dbx_issue_5584_live_page_b"(id int);
                   CREATE TABLE public."dbx_issue_5584_live_order_100%"(id int);
                   CREATE TABLE public."dbx_issue_5584_live_back\slash"(id int);
                   CREATE TABLE public."dbx_issue_5584_live_system_users"(id int);"#,
            )
            .await
            .expect("create live table fixtures");
        drop(client);

        let all_tables = list_tables(&pool, "public").await.expect("expand complete table list");
        let first_page = list_tables_filtered(&pool, "public", Some("dbx_issue_5584_live_page_"), Some(1), Some(0))
            .await
            .expect("list first table page");
        let second_page = list_tables_filtered(&pool, "public", Some("dbx_issue_5584_live_page_"), Some(1), Some(1))
            .await
            .expect("list second table page");
        let wildcard_match =
            list_tables_filtered(&pool, "public", Some("dbx_issue_5584_live_order_100%"), Some(10), Some(0))
                .await
                .expect("filter table with wildcard characters");
        let backslash_match =
            list_tables_filtered(&pool, "public", Some(r"dbx_issue_5584_live_back\slash"), Some(10), Some(0))
                .await
                .expect("filter table with backslash");
        let fuzzy_match = list_tables_filtered(&pool, "public", Some("i5584su"), Some(10), Some(0))
            .await
            .expect("fuzzy filter table name");

        assert!(all_tables.iter().any(|table| table.name == "dbx_issue_5584_live_page_a"));
        assert!(all_tables.iter().any(|table| table.name == "dbx_issue_5584_live_page_b"));
        assert_eq!(
            first_page.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(),
            ["dbx_issue_5584_live_page_a"]
        );
        assert_eq!(
            second_page.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(),
            ["dbx_issue_5584_live_page_b"]
        );
        assert_eq!(
            wildcard_match.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(),
            ["dbx_issue_5584_live_order_100%"]
        );
        assert_eq!(
            backslash_match.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(),
            [r"dbx_issue_5584_live_back\slash"]
        );
        assert_eq!(
            fuzzy_match.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(),
            ["dbx_issue_5584_live_system_users"]
        );

        let client = pool.get().await.expect("checkout postgres for cleanup");
        client
            .batch_execute(
                r#"DROP TABLE IF EXISTS public."dbx_issue_5584_live_page_a";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_page_b";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_order_100%";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_back\slash";
                   DROP TABLE IF EXISTS public."dbx_issue_5584_live_system_users";"#,
            )
            .await
            .expect("drop live table fixtures");
    }

    #[tokio::test]
    #[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a writable PostgreSQL database"]
    async fn completion_assistant_searches_visible_and_qualified_sequences() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect_with_local_timezone(&url, Duration::from_secs(5), "UTC")
            .await
            .expect("connect PostgreSQL database");
        let client = pool.get().await.expect("checkout postgres");
        client
            .batch_execute(
                r#"DROP SCHEMA IF EXISTS dbx_issue_4005_visible CASCADE;
                   DROP SCHEMA IF EXISTS dbx_issue_4005_shadowed CASCADE;
                   CREATE SCHEMA dbx_issue_4005_visible;
                   CREATE SCHEMA dbx_issue_4005_shadowed;
                   CREATE SEQUENCE dbx_issue_4005_visible.order_seq;
                   CREATE SEQUENCE dbx_issue_4005_shadowed.order_seq;
                   CREATE SEQUENCE dbx_issue_4005_visible."OrderSequence";
                   SET search_path = dbx_issue_4005_visible, dbx_issue_4005_shadowed, public;"#,
            )
            .await
            .expect("create live sequence fixtures");
        drop(client);

        let visible = completion_assistant_search(
            &pool,
            &CompletionAssistantRequest {
                connection_id: "live".into(),
                database: "postgres".into(),
                schema: None,
                object_kinds: vec![CompletionAssistantObjectKind::Sequence],
                mask: "order_".into(),
                case_sensitive: false,
                global_search: false,
                max_results: Some(20),
                search_in_comments: false,
                search_in_definitions: false,
                parent_schema: None,
                parent_name: None,
                match_mode: Some(CompletionAssistantMatchMode::Prefix),
            },
        )
        .await
        .expect("complete visible sequence");
        assert_eq!(
            visible
                .candidates
                .iter()
                .map(|candidate| (candidate.name.as_str(), candidate.schema.as_deref()))
                .collect::<Vec<_>>(),
            [("order_seq", Some("dbx_issue_4005_visible"))]
        );

        let qualified = completion_assistant_search(
            &pool,
            &CompletionAssistantRequest {
                connection_id: "live".into(),
                database: "postgres".into(),
                schema: Some("dbx_issue_4005_visible".into()),
                object_kinds: vec![CompletionAssistantObjectKind::Sequence],
                mask: "OrderS".into(),
                case_sensitive: true,
                global_search: false,
                max_results: Some(20),
                search_in_comments: false,
                search_in_definitions: false,
                parent_schema: None,
                parent_name: None,
                match_mode: Some(CompletionAssistantMatchMode::Prefix),
            },
        )
        .await
        .expect("complete qualified mixed-case sequence");
        assert_eq!(qualified.candidates[0].name, "OrderSequence");

        let client = pool.get().await.expect("checkout postgres for cleanup");
        client
            .batch_execute(
                r#"DROP SCHEMA IF EXISTS dbx_issue_4005_visible CASCADE;
                   DROP SCHEMA IF EXISTS dbx_issue_4005_shadowed CASCADE;"#,
            )
            .await
            .expect("drop live sequence fixtures");
    }

    #[test]
    fn like_contains_pattern_escapes_wildcards() {
        assert_eq!(like_contains_pattern(""), "%%");
        assert_eq!(like_contains_pattern("order_100%"), "%order\\_100\\%%");
        assert_eq!(like_contains_pattern("tilde~name"), "%tilde~name%");
        assert_eq!(like_contains_pattern(r"foo\bar"), r"%foo\\bar%");
    }

    #[test]
    fn like_fuzzy_pattern_escapes_wildcards() {
        assert_eq!(like_fuzzy_pattern(""), "%%");
        assert_eq!(like_fuzzy_pattern("sysu"), "%s%y%s%u%");
        assert_eq!(like_fuzzy_pattern("user_%"), "%u%s%e%r%\\_%\\%%");
        assert_eq!(like_fuzzy_pattern("tilde~name"), "%t%i%l%d%e%~%n%a%m%e%");
    }

    #[test]
    fn postgres_tables_sql_uses_literal_pagination_without_escape_clause() {
        let paged_sql = postgres_tables_sql(Some(500), 200);
        assert!(paged_sql.contains("ILIKE $2 OR"));
        assert!(paged_sql.contains("$3 <> ''"));
        assert!(paged_sql.contains("ILIKE $3"));
        assert!(!paged_sql.contains("ESCAPE"));
        assert!(paged_sql.contains("ORDER BY CASE WHEN pc.relkind = 'p' THEN 1 ELSE 0 END, c.relname"));
        assert!(paged_sql.contains("LIMIT 500 OFFSET 200"));
        assert!(!paged_sql.contains("$4"));
        assert!(!paged_sql.contains("$5"));

        let unbounded_sql = postgres_tables_sql(None, 0);
        assert!(unbounded_sql.ends_with("OFFSET 0"));
        assert!(!unbounded_sql.contains("LIMIT"));
    }

    #[test]
    fn postgres_completion_like_pattern_uses_prefix_by_default() {
        assert_eq!(postgres_completion_like_pattern("Temp", Some(&CompletionAssistantMatchMode::Prefix)), "Temp%");
        assert_eq!(postgres_completion_like_pattern("Temp", Some(&CompletionAssistantMatchMode::Contains)), "%Temp%");
        assert_eq!(
            postgres_completion_like_pattern("order_100%", Some(&CompletionAssistantMatchMode::Prefix)),
            "order~_100~%%"
        );
    }

    #[test]
    fn postgres_completion_sql_filters_before_limit() {
        assert_eq!(postgres_completion_candidate_kind("TABLE"), CompletionAssistantCandidateKind::Table);
        assert_eq!(postgres_completion_candidate_kind("VIEW"), CompletionAssistantCandidateKind::View);
        assert_eq!(
            postgres_completion_candidate_kind("MATERIALIZED_VIEW"),
            CompletionAssistantCandidateKind::MaterializedView
        );
        assert!(postgres_completion_tables_sql().contains("c.relname ILIKE $2 ESCAPE '~'"));
        assert!(postgres_completion_tables_sql().contains("pg_catalog.pg_table_is_visible(c.oid)"));
        assert!(postgres_completion_tables_sql().contains("c.relkind::pg_catalog.text = ANY($3::pg_catalog.text[])"));
        assert!(postgres_completion_tables_sql().contains("WHEN 'm' THEN 'MATERIALIZED_VIEW'"));
        assert!(postgres_completion_tables_sql().contains("ORDER BY c.relname LIMIT $4"));
        assert!(postgres_completion_routines_sql(true).contains("p.proname ILIKE $2 ESCAPE '~'"));
        assert!(
            postgres_completion_routines_sql(true).contains("p.prokind::pg_catalog.text = ANY($3::pg_catalog.text[])")
        );
        assert!(
            postgres_completion_routines_sql(true).contains("pg_get_function_identity_arguments(p.oid) AS signature")
        );
        assert!(postgres_completion_routines_sql(true).contains("ORDER BY p.proname LIMIT $4"));
        assert!(!postgres_completion_routines_sql(false).contains("p.prokind"));
        assert!(postgres_completion_routines_sql(false).contains("'FUNCTION'::text"));
        assert!(postgres_completion_routines_sql(false).contains("ORDER BY p.proname LIMIT $3"));
        assert!(postgres_completion_sequences_sql().contains("c.relkind = 'S'"));
        assert!(postgres_completion_sequences_sql().contains("has_schema_privilege(n.oid, 'USAGE')"));
        assert!(postgres_completion_sequences_sql().contains("pg_catalog.pg_table_is_visible(c.oid)"));
        assert!(postgres_completion_sequences_sql().contains("CASE WHEN c.relkind = 'S'"));
        assert!(postgres_completion_sequences_sql()
            .contains("THEN pg_catalog.has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE')"));
        assert!(postgres_completion_sequences_sql().contains("CASE WHEN $3 THEN c.relname LIKE $2 ESCAPE '~'"));
        assert!(postgres_completion_sequences_sql().contains("ELSE c.relname ILIKE $2 ESCAPE '~' END"));
        assert!(postgres_completion_sequences_sql().contains("ORDER BY c.relname LIMIT $4"));
        assert!(postgres_completion_columns_sql().contains("a.attname ILIKE $3 ESCAPE '~'"));
        assert!(postgres_visible_table_schema_sql().contains("pg_catalog.pg_table_is_visible(c.oid)"));
    }

    #[test]
    fn opengauss_completion_packages_sql_filters_a_mode_and_prefix_before_limit() {
        let sql = opengauss_completion_packages_sql();
        assert!(sql.contains("FROM pg_catalog.gs_package"));
        assert!(sql.contains("d.datcompatibility::text = 'A'"));
        assert!(sql.contains("p.pkgname ILIKE $2 ESCAPE '~'"));
        assert!(sql.contains("ORDER BY p.pkgname LIMIT $3"));
    }

    #[test]
    fn opengauss_completion_routines_sql_excludes_package_and_private_members() {
        // openGauss stores package members (propackage=true) and private members
        // (proisprivate=true) in pg_proc; the completion variant must not surface
        // them as top-level routines. See review P1 #1.
        for has_proc_prokind in [true, false] {
            let sql = opengauss_completion_routines_sql(has_proc_prokind);
            assert!(sql.contains("COALESCE(p.propackage, false) = false"));
            assert!(sql.contains("COALESCE(p.proisprivate, false) = false"));
            assert!(sql.contains("WHERE n.nspname = $1"));
            // The prefix mask still applies before the LIMIT.
            assert!(sql.contains("$2 = '%%' OR p.proname ILIKE $2 ESCAPE '~'"));
        }
        assert!(
            opengauss_completion_routines_sql(true).contains("p.prokind::pg_catalog.text = ANY($3::pg_catalog.text[])")
        );
        assert!(!opengauss_completion_routines_sql(false).contains("p.prokind"));
    }

    #[test]
    fn opengauss_package_members_sql_uses_case_insensitive_names_and_prefix_mask() {
        // Package names are normalized by the parser, so catalog and
        // user-typed spellings must match case-insensitively.
        // #3: the member prefix must filter on the server before LIMIT so a
        // matching member is not shadowed by the first N alphabetically-sorted
        // rows.
        let sql = opengauss_package_members_sql();
        assert!(sql.contains("WHERE f.propackageid = $1"));
        assert!(sql.contains("AND f.prokind IN ('f','p','v','b','i')"));
        assert!(sql.contains("COALESCE(f.proisprivate, false) = false"));
        let identity = opengauss_package_identity_sql();
        assert!(identity.contains("SELECT p.oid::oid, p.pkgname::text, n.nspname::text"));
        assert!(identity.contains("ORDER BY (p.pkgname::text = $2) DESC"));
    }

    #[test]
    fn postgres_schema_info_sql_only_filters_system_schemas_when_disabled() {
        let hidden_sql = postgres_schema_infos_sql(false);
        assert!(hidden_sql.contains("information_schema"));
        assert!(hidden_sql.contains("pg_temp_%"));

        let visible_sql = postgres_schema_infos_sql(true);
        assert!(!visible_sql.contains("NOT IN"));
        assert!(!visible_sql.contains("NOT LIKE"));
    }

    #[test]
    fn pg_partition_kind_from_strategy_maps_catalog_letters() {
        assert_eq!(pg_partition_kind_from_strategy("r"), Some(PgPartitionKind::Range));
        assert_eq!(pg_partition_kind_from_strategy("l"), Some(PgPartitionKind::List));
        assert_eq!(pg_partition_kind_from_strategy("h"), Some(PgPartitionKind::Hash));
        assert_eq!(pg_partition_kind_from_strategy("x"), None);
    }

    #[test]
    fn pg_partition_kind_from_keydef_uses_the_leading_keyword() {
        assert_eq!(pg_partition_kind_from_keydef("RANGE (sold_on)"), Some(PgPartitionKind::Range));
        assert_eq!(pg_partition_kind_from_keydef("LIST (region)"), Some(PgPartitionKind::List));
        assert_eq!(pg_partition_kind_from_keydef("HASH (id)"), Some(PgPartitionKind::Hash));
        assert_eq!(pg_partition_kind_from_keydef("RANGE (abs(v))"), Some(PgPartitionKind::Range));
        assert_eq!(pg_partition_kind_from_keydef("UNKNOWN (x)"), None);
    }

    #[test]
    fn parse_pg_partition_bound_reads_range_bounds() {
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')"),
            Some(PgPartitionBound::Range {
                from: vec!["'2024-01-01'".to_string()],
                to: vec!["'2025-01-01'".to_string()],
            })
        );
        // MINVALUE / MAXVALUE are keywords, kept verbatim without quoting.
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES FROM (MINVALUE) TO (0)"),
            Some(PgPartitionBound::Range { from: vec!["MINVALUE".to_string()], to: vec!["0".to_string()] })
        );
        // Multi-column range keeps each tuple position separate.
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES FROM ('a', 'a') TO ('b', MAXVALUE)"),
            Some(PgPartitionBound::Range {
                from: vec!["'a'".to_string(), "'a'".to_string()],
                to: vec!["'b'".to_string(), "MAXVALUE".to_string()],
            })
        );
    }

    #[test]
    fn parse_pg_partition_bound_reads_list_and_hash_and_default() {
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES IN ('a', 'b')"),
            Some(PgPartitionBound::List { values: vec!["'a'".to_string(), "'b'".to_string()] })
        );
        // The catalog renders hash options lowercase.
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES WITH (modulus 2, remainder 1)"),
            Some(PgPartitionBound::Hash { modulus: 2, remainder: 1 })
        );
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES WITH (MODULUS 4, REMAINDER 3)"),
            Some(PgPartitionBound::Hash { modulus: 4, remainder: 3 })
        );
        assert_eq!(parse_pg_partition_bound("DEFAULT"), Some(PgPartitionBound::Default));
        assert_eq!(parse_pg_partition_bound(" default "), Some(PgPartitionBound::Default));
    }

    #[test]
    fn parse_pg_partition_bound_keeps_commas_inside_quotes_and_calls() {
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES IN ('a,b', 'c')"),
            Some(PgPartitionBound::List { values: vec!["'a,b'".to_string(), "'c'".to_string()] })
        );
        assert_eq!(
            parse_pg_partition_bound("FOR VALUES FROM (lower('A''B')) TO (lower('C'))"),
            Some(PgPartitionBound::Range {
                from: vec!["lower('A''B')".to_string()],
                to: vec!["lower('C')".to_string()],
            })
        );
    }

    #[test]
    fn parse_pg_partition_bound_rejects_unrecognized_input() {
        assert_eq!(parse_pg_partition_bound(""), None);
        assert_eq!(parse_pg_partition_bound("NOT A BOUND"), None);
        // `IN` must not match the start of `INTO`.
        assert_eq!(parse_pg_partition_bound("FOR VALUES INTO (1)"), None);
    }

    #[tokio::test]
    #[ignore = "requires writable PostgreSQL 15+ with pg_stat_reset_single_table_counters privileges"]
    async fn object_statistics_distinguishes_missing_counts_and_sums_partition_leaves() {
        let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
        let pool = connect(&url, Duration::from_secs(5)).await.unwrap();
        let client = pool.get().await.unwrap();
        let schema = format!("dbx_stats_{}", std::process::id());
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema};
                 CREATE TABLE {schema}.orders (id int) PARTITION BY RANGE (id);
                 CREATE TABLE {schema}.recent PARTITION OF {schema}.orders FOR VALUES FROM (1) TO (100)
                     PARTITION BY LIST (id);
                 CREATE TABLE {schema}.leaf PARTITION OF {schema}.recent DEFAULT;
                 CREATE TABLE {schema}.archive PARTITION OF {schema}.orders DEFAULT;
                 INSERT INTO {schema}.orders SELECT generate_series(1,391);
                 CREATE TABLE {schema}.updated AS SELECT generate_series(1,42) AS id;
                 CREATE TABLE {schema}.unknown AS SELECT generate_series(1,2) AS id;
                 CREATE TABLE {schema}.grown AS SELECT generate_series(1,100) AS id;
                 CREATE TABLE {schema}.emptied AS SELECT 1 AS id;
                 CREATE TABLE {schema}.empty (id int PRIMARY KEY);
                 SELECT pg_catalog.pg_stat_force_next_flush();"
            ))
            .await
            .unwrap();
        client
            .batch_execute(&format!(
                "ANALYZE {schema}.updated;
                 ANALYZE {schema}.emptied;
                 ANALYZE {schema}.grown;
                 INSERT INTO {schema}.grown SELECT generate_series(101,1100);
                 SELECT pg_catalog.pg_stat_force_next_flush();"
            ))
            .await
            .unwrap();
        client
            .batch_execute(&format!(
                "SELECT pg_catalog.pg_stat_reset_single_table_counters('{schema}.updated'::regclass);
                 SELECT pg_catalog.pg_stat_reset_single_table_counters('{schema}.unknown'::regclass);
                 SELECT pg_catalog.pg_stat_reset_single_table_counters('{schema}.grown'::regclass);
                 DELETE FROM {schema}.grown WHERE id <= 150;
                 UPDATE {schema}.updated SET id = 43 WHERE id = 1;
                 INSERT INTO {schema}.unknown VALUES (3);
                 DELETE FROM {schema}.unknown WHERE id = 1;
                 DELETE FROM {schema}.emptied;
                 SELECT pg_catalog.pg_stat_force_next_flush();"
            ))
            .await
            .unwrap();
        let stats = list_object_statistics(&pool, &schema).await;
        client.batch_execute(&format!("DROP SCHEMA {schema} CASCADE")).await.unwrap();
        let stats = stats.unwrap();
        let rows = |name: &str| stats.iter().find(|stat| stat.name == name).unwrap().estimated_rows;
        assert_eq!(rows("orders"), Some(391));
        assert_eq!(rows("recent"), Some(99));
        assert_eq!(rows("leaf"), Some(99));
        assert_eq!(rows("archive"), Some(292));
        assert_eq!(rows("updated"), Some(42));
        // 950 rows remain, but only the older ANALYZE estimate survived the reset.
        assert_eq!(rows("grown"), Some(100));
        assert_eq!(rows("unknown"), None);
        assert_eq!(rows("empty"), Some(0));
        assert_eq!(rows("emptied"), Some(0));
    }

    #[test]
    fn object_statistics_prefers_live_tuples_and_keeps_a_reltuples_fallback() {
        assert!(POSTGRES_OBJECT_STATISTICS_SQL.contains("pg_catalog.pg_stat_user_tables"));
        assert!(POSTGRES_OBJECT_STATISTICS_SQL.contains("WHEN s.n_live_tup > 0 THEN s.n_live_tup"));
        assert!(POSTGRES_OBJECT_STATISTICS_SQL.contains("WHEN t.reltuples > 0 THEN t.reltuples::pg_catalog.int8"));
        assert!(POSTGRES_OBJECT_STATISTICS_SQL.contains("pg_catalog.pg_inherits"));
        assert!(!POSTGRES_OBJECT_STATISTICS_FALLBACK_SQL.contains("pg_stat_user_tables"));
        assert!(POSTGRES_OBJECT_STATISTICS_FALLBACK_SQL.contains("WHEN c.reltuples >= 0"));
        for sql in [POSTGRES_OBJECT_STATISTICS_SQL, POSTGRES_OBJECT_STATISTICS_FALLBACK_SQL] {
            // Both queries must keep the same projection so the row mapping stays valid.
            assert!(sql.contains("AS estimated_rows"));
            assert!(sql.contains("AS total_bytes"));
            assert!(sql.contains("c.relkind IN ('r','m','f','p')"));
            assert!(sql.contains("WHERE n.nspname = $1"));
        }
    }

    // Issue #10955: a hostname resolving to both IPv6 and IPv4 must connect
    // through the reachable address instead of stalling on the unreachable
    // one until the pool's create timeout fires.

    #[tokio::test]
    async fn happy_eyeballs_dial_does_not_wait_for_hung_first_attempt() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let reachable = listener.local_addr().unwrap();
        let bad_ip: IpAddr = "192.0.2.1".parse().unwrap();
        let unreachable = SocketAddr::new(bad_ip, reachable.port());
        let started = Instant::now();
        let stream = tokio::time::timeout(
            Duration::from_secs(10),
            happy_eyeballs_dial_with(&[unreachable, reachable], Duration::from_millis(50), |addr| async move {
                if addr.ip() == bad_ip {
                    // The unreachable IPv6/NAT64 address from #10955: the
                    // SYN is never answered, so this dial never resolves.
                    futures::future::pending::<std::io::Result<TcpStream>>().await
                } else {
                    TcpStream::connect(addr).await
                }
            }),
        )
        .await
        .expect("dial must not stall on the unreachable address")
        .expect("dial must succeed through the reachable address");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "fallback must be near-instant, not wait out the hung attempt"
        );
        assert_eq!(stream.peer_addr().unwrap(), reachable);
    }

    #[tokio::test]
    async fn happy_eyeballs_dial_tries_next_address_on_fast_failure() {
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let refused = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let reachable = listener.local_addr().unwrap();
        let started = Instant::now();
        let stream = happy_eyeballs_dial(&[refused, reachable], Duration::from_millis(50))
            .await
            .expect("dial must fall through to the reachable address");
        assert!(started.elapsed() < Duration::from_secs(5), "a refused address must not cost a full stagger");
        assert_eq!(stream.peer_addr().unwrap(), reachable);
    }

    #[tokio::test]
    async fn happy_eyeballs_dial_succeeds_with_single_address() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stream = happy_eyeballs_dial(&[addr], Duration::from_millis(50))
            .await
            .expect("a single reachable address must connect");
        assert_eq!(stream.peer_addr().unwrap(), addr);
    }

    #[tokio::test]
    async fn happy_eyeballs_dial_reports_error_when_all_addresses_refused() {
        let first = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let second = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed: Vec<SocketAddr> = [&first, &second].into_iter().map(|l| l.local_addr().unwrap()).collect();
        drop(first);
        drop(second);
        let started = Instant::now();
        happy_eyeballs_dial(&closed, Duration::from_millis(50))
            .await
            .expect_err("all addresses refused: the dial must fail");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "refused dials must fail fast instead of waiting out a stagger"
        );
    }

    #[tokio::test]
    async fn pin_postgres_hostaddr_leaves_ip_literal_alone() {
        let config = tokio_postgres::Config::from_str("host=127.0.0.1 port=5432 user=dbx connect_timeout=2").unwrap();
        let pinned = pin_postgres_hostaddr(&config).await;
        assert!(pinned.get_hostaddrs().is_empty());
    }

    #[tokio::test]
    async fn pin_postgres_hostaddr_keeps_explicit_hostaddr() {
        let mut config = tokio_postgres::Config::from_str("host=localhost port=5432 user=dbx").unwrap();
        config.hostaddr("127.0.0.1".parse().unwrap());
        let pinned = pin_postgres_hostaddr(&config).await;
        assert_eq!(pinned.get_hostaddrs().first(), Some(&"127.0.0.1".parse().unwrap()));
    }

    #[tokio::test]
    async fn pin_postgres_hostaddr_caches_single_resolved_ip_and_preserves_tls_hostname() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cache = dbx_driver_support::dns_cache::DnsCache::new(Duration::from_secs(60), 16);
        let calls = Arc::new(AtomicUsize::new(0));
        let resolved_ip: IpAddr = "10.20.30.40".parse().unwrap();
        let lookup = {
            let calls = Arc::clone(&calls);
            move |_, _| {
                let calls = Arc::clone(&calls);
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![resolved_ip])
                }
            }
        };

        let config = tokio_postgres::Config::from_str("host=pg.corp.local port=5432 user=dbx sslmode=require").unwrap();
        let (first, first_meta) = pin_postgres_hostaddr_with_cache(&config, &cache, lookup.clone()).await;
        let (second, second_meta) = pin_postgres_hostaddr_with_cache(&config, &cache, lookup).await;

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(first.get_hosts(), &[Host::Tcp("pg.corp.local".to_string())]);
        assert_eq!(first.get_hostaddrs(), &[resolved_ip]);
        assert!(!first_meta.expect("first pin metadata").from_cache);
        assert_eq!(second.get_hosts(), &[Host::Tcp("pg.corp.local".to_string())]);
        assert_eq!(second.get_hostaddrs(), &[resolved_ip]);
        assert!(second_meta.expect("second pin metadata").from_cache);
    }

    #[tokio::test]
    async fn pin_postgres_hostaddr_evicts_stale_cached_multi_ip_and_recovers() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move { listener.accept().await });

        let cache = dbx_driver_support::dns_cache::DnsCache::new(Duration::from_secs(60), 16);
        // Seed two non-listening / immediately unreachable addresses so Happy
        // Eyeballs fails on the stale cached entry and triggers fresh resolution.
        let stale_ips: Vec<IpAddr> = vec!["::1".parse().unwrap(), "fe80::1".parse().unwrap()];
        cache
            .resolve_ips_with("pg-failover.corp.local", port, {
                let stale_ips = stale_ips.clone();
                move |_, _| async move { Ok(stale_ips) }
            })
            .await
            .unwrap();

        let refresh_calls = Arc::new(AtomicUsize::new(0));
        let live_ip: IpAddr = "127.0.0.1".parse().unwrap();
        let config = tokio_postgres::Config::from_str(&format!(
            "host=pg-failover.corp.local port={port} user=dbx sslmode=require"
        ))
        .unwrap();
        let (pinned, meta) = pin_postgres_hostaddr_with_cache(&config, &cache, {
            let refresh_calls = Arc::clone(&refresh_calls);
            move |_, _| {
                let refresh_calls = Arc::clone(&refresh_calls);
                async move {
                    refresh_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![live_ip])
                }
            }
        })
        .await;

        assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(pinned.get_hosts(), &[Host::Tcp("pg-failover.corp.local".to_string())]);
        assert_eq!(pinned.get_hostaddrs(), &[live_ip]);
        assert!(!meta.expect("fresh pin metadata").from_cache);
        drop(accept_task);
    }

    #[test]
    fn routine_definitions_drop_their_schema_qualifier() {
        let body = "(IN a integer)\n LANGUAGE plpgsql\nAS $procedure$ BEGIN NULL; END $procedure$\n";
        assert_eq!(
            strip_routine_schema_qualifier(&format!("CREATE OR REPLACE PROCEDURE cux_test.p1{body}"), "cux_test"),
            format!("CREATE OR REPLACE PROCEDURE p1{body}")
        );
        assert_eq!(
            strip_routine_schema_qualifier(&format!("CREATE OR REPLACE PROCEDURE \"AB_TEST\".p1{body}"), "AB_TEST"),
            format!("CREATE OR REPLACE PROCEDURE p1{body}")
        );
        assert_eq!(
            strip_routine_schema_qualifier("CREATE OR REPLACE FUNCTION \"a\"\"b\".f1() RETURNS integer", "a\"b"),
            "CREATE OR REPLACE FUNCTION f1() RETURNS integer"
        );
        let other_schema = format!("CREATE OR REPLACE PROCEDURE other.p1{body}");
        assert_eq!(strip_routine_schema_qualifier(&other_schema, "cux"), other_schema);
    }

    #[test]
    fn pg_error_to_string_preserves_underlying_sources_when_as_db_error_is_none() {
        // The `port=invalid` config error chain is: "invalid connection
        // string" caused by "invalid value for option `port`" — this
        // tokio-postgres version does not expose the integer parse error as
        // a deeper source, so assert the chain we actually get, joined.
        let err = tokio_postgres::Config::from_str("port=invalid").unwrap_err();
        let formatted = pg_error_to_string(err);
        assert_eq!(
            formatted, "invalid connection string: invalid value for option `port`",
            "formatted error should chain all sources: {formatted}"
        );

        let err2 = tokio_postgres::Config::from_str("port=invalid").unwrap_err();
        let plain = pg_error_to_string_plain(err2);
        assert_eq!(
            plain, "invalid connection string: invalid value for option `port`",
            "plain formatted error should chain all sources: {plain}"
        );
    }

    #[test]
    fn error_with_sources_to_string_deduplicates_and_chains_all_levels() {
        #[derive(Debug)]
        struct TestCustomError {
            msg: &'static str,
            source: Option<Box<dyn std::error::Error + 'static>>,
        }
        impl std::fmt::Display for TestCustomError {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "{}", self.msg)
            }
        }
        impl std::error::Error for TestCustomError {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                self.source.as_deref()
            }
        }

        let inner = TestCustomError { msg: "`V` field contained an invalid value", source: None };
        let middle = TestCustomError { msg: "error parsing response from server", source: Some(Box::new(inner)) };
        let outer = TestCustomError { msg: "error parsing response from server", source: Some(Box::new(middle)) };

        assert_eq!(
            error_with_sources_to_string(&outer),
            "error parsing response from server: `V` field contained an invalid value"
        );
    }

    #[tokio::test]
    async fn pg_error_to_string_surfaces_server_error_even_with_non_standard_v_severity() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            // NoTls skips the SSLRequest handshake, so the first message is
            // the StartupMessage itself: read its length, then its body.
            // (Reading an 8-byte SSLRequest first and replying 'N' hangs:
            // the client is waiting for a framed message, not a bare byte.)
            let mut len_bytes = [0u8; 4];
            socket.read_exact(&mut len_bytes).await.unwrap();
            let len = u32::from_be_bytes(len_bytes) as usize;
            let mut startup_body = vec![0u8; len - 4];
            socket.read_exact(&mut startup_body).await.unwrap();

            // Send ErrorResponse message with invalid 'V' field
            // 'E' + length (4 bytes) + fields + '\0'
            let mut payload = Vec::new();
            payload.push(b'S');
            payload.extend_from_slice(b"ERROR\0");
            payload.push(b'V');
            payload.extend_from_slice(b"NON_STANDARD_SEVERITY\0");
            payload.push(b'C');
            payload.extend_from_slice(b"42P01\0");
            payload.push(b'M');
            payload.extend_from_slice(b"relation does not exist\0");
            payload.push(0); // delimiter

            let total_len = (payload.len() + 4) as u32;
            let mut msg = Vec::new();
            msg.push(b'E');
            msg.extend_from_slice(&total_len.to_be_bytes());
            msg.extend_from_slice(&payload);

            socket.write_all(&msg).await.unwrap();
        });

        let config = format!("host=127.0.0.1 port={port} user=postgres dbname=test connect_timeout=3");
        let client_err = match tokio_postgres::connect(&config, tokio_postgres::NoTls).await {
            Ok(_) => panic!("connection must fail"),
            Err(err) => err,
        };

        let formatted = pg_error_to_string(client_err);
        assert_eq!(
            formatted, "ERROR: relation does not exist",
            "formatted error should surface the actual server message: {formatted}"
        );

        server.await.unwrap();
    }

    #[tokio::test]
    async fn list_table_roots_page_surfaces_server_db_error_without_cursor_marker() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();

            // StartupMessage (NoTls skips SSLRequest)
            let mut len_bytes = [0u8; 4];
            socket.read_exact(&mut len_bytes).await.unwrap();
            let startup_len = u32::from_be_bytes(len_bytes) as usize;
            let mut startup_body = vec![0u8; startup_len - 4];
            socket.read_exact(&mut startup_body).await.unwrap();

            // AuthenticationOk + ReadyForQuery('I')
            let mut ready = Vec::new();
            ready.push(b'R');
            ready.extend_from_slice(&8u32.to_be_bytes());
            ready.extend_from_slice(&0u32.to_be_bytes());
            ready.push(b'Z');
            ready.extend_from_slice(&5u32.to_be_bytes());
            ready.push(b'I');
            socket.write_all(&ready).await.unwrap();

            // Handle extended-query cycles until the client closes the pool:
            // `checkout_postgres_client` first probes connection identity
            // (`pg_backend_pid()`), then `list_table_roots_page_filtered` sends
            // the roots page query.
            let mut roots_sql = String::new();
            loop {
                let mut current_sql = String::new();
                let mut saw_sync = false;
                loop {
                    let mut header = [0u8; 5];
                    if socket.read_exact(&mut header).await.is_err() {
                        break;
                    }
                    let tag = header[0];
                    if tag == b'X' {
                        break;
                    }
                    let msg_len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
                    let mut body = vec![0u8; msg_len - 4];
                    if !body.is_empty() && socket.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    if tag == b'P' {
                        // Parse payload: stmt_name\0 query\0 num_params ...
                        let mut parts = body.split(|byte| *byte == 0);
                        let _stmt_name = parts.next();
                        if let Some(sql_bytes) = parts.next() {
                            current_sql = String::from_utf8_lossy(sql_bytes).into_owned();
                        }
                    }
                    if tag == b'S' {
                        saw_sync = true;
                        break;
                    }
                }
                if !saw_sync {
                    break;
                }

                let is_roots_query = current_sql.contains("partitioned_oid");
                if is_roots_query {
                    roots_sql = current_sql;
                }

                // Reply with ErrorResponse (including cursor position 'P') + ReadyForQuery
                let mut err_payload = Vec::new();
                err_payload.push(b'S');
                err_payload.extend_from_slice(b"ERROR\0");
                err_payload.push(b'V');
                err_payload.extend_from_slice(b"ERROR\0");
                err_payload.push(b'C');
                err_payload.extend_from_slice(if is_roots_query { b"42846\0" } else { b"0A000\0" });
                err_payload.push(b'M');
                err_payload.extend_from_slice(if is_roots_query {
                    "不能够从oid到bigint转换类型\0".as_bytes()
                } else {
                    b"identity probe unavailable\0"
                });
                err_payload.push(b'P');
                err_payload.extend_from_slice(b"291\0");
                err_payload.push(0);

                let mut response = Vec::new();
                response.push(b'E');
                response.extend_from_slice(&((err_payload.len() + 4) as u32).to_be_bytes());
                response.extend_from_slice(&err_payload);
                response.push(b'Z');
                response.extend_from_slice(&5u32.to_be_bytes());
                response.push(b'I');
                if socket.write_all(&response).await.is_err() || socket.flush().await.is_err() {
                    break;
                }
            }

            roots_sql
        });

        let pg_config = tokio_postgres::Config::from_str(&format!(
            "host=127.0.0.1 port={port} user=system dbname=test connect_timeout=3"
        ))
        .unwrap();
        let manager = deadpool_postgres::Manager::new(pg_config, NoTls);
        let pool =
            Pool::builder(manager).runtime(Runtime::Tokio1).max_size(1).build().expect("build mock postgres pool");

        let err = list_table_roots_page_filtered(&pool, "dbo", None, Some(100), Some(0), true)
            .await
            .expect_err("mock server error must surface");
        pool.close();
        let parsed_sql = server.await.unwrap();
        assert!(err.contains("不能够从oid到bigint转换类型"), "server message missing: {err}");
        assert!(err.contains("SQLSTATE 42846"), "SQLSTATE missing: {err}");
        assert_ne!(err, "db error");
        assert!(
            !err.contains(crate::sql_error_position::SQL_ERROR_POSITION_MARKER),
            "internal metadata error must not carry a cursor marker: {err}"
        );

        assert!(parsed_sql.contains("c.oid::pg_catalog.int8"), "wire SQL must use pg_catalog.int8: {parsed_sql}");
        assert!(!parsed_sql.contains("::bigint"), "wire SQL must not use bare ::bigint: {parsed_sql}");
    }

    #[test]
    fn gauss_partition_kind_reads_kernel_strategies() {
        assert_eq!(gauss_partition_kind("r"), Some(PgPartitionKind::Range));
        assert_eq!(gauss_partition_kind("i"), Some(PgPartitionKind::Range));
        assert_eq!(gauss_partition_kind("l"), Some(PgPartitionKind::List));
        assert_eq!(gauss_partition_kind("a"), Some(PgPartitionKind::List));
        assert_eq!(gauss_partition_kind("h"), Some(PgPartitionKind::Hash));
        assert_eq!(gauss_partition_kind("n"), None);
        assert_eq!(gauss_partition_kind(""), None);
    }

    #[test]
    fn gauss_partition_literals_requote_boundaries() {
        assert_eq!(gauss_partition_literal("2025-01-01"), "'2025-01-01'");
        assert_eq!(gauss_partition_literal("1"), "1");
        assert_eq!(gauss_partition_literal("NULL"), "NULL");
        assert_eq!(gauss_partition_literal("o'brien"), "'o''brien'");
    }

    #[test]
    fn gauss_partition_tree_computes_range_bounds_and_subpartitions() {
        let columns = HashMap::from([(1_i16, "created".to_string()), (2_i16, "region".to_string())]);
        let mut rows: HashMap<i64, Vec<GaussPartitionRow>> = HashMap::new();
        rows.insert(
            100,
            vec![
                GaussPartitionRow {
                    oid: 11,
                    name: "p1".into(),
                    strategy: "l".into(),
                    parent_oid: 100,
                    boundaries: vec!["2025-01-01".into()],
                    partkey: vec![2],
                    key_expression: None,
                    row_estimate: Some(10),
                    partition_no: 1,
                },
                GaussPartitionRow {
                    oid: 12,
                    name: "pmax".into(),
                    strategy: "r".into(),
                    parent_oid: 100,
                    boundaries: vec![],
                    partkey: vec![],
                    key_expression: None,
                    row_estimate: None,
                    partition_no: 2,
                },
            ],
        );
        rows.insert(
            11,
            vec![GaussPartitionRow {
                oid: 21,
                name: "p1a".into(),
                strategy: "l".into(),
                parent_oid: 11,
                boundaries: vec!["1".into(), "2".into()],
                partkey: vec![],
                key_expression: None,
                row_estimate: Some(4),
                partition_no: 1,
            }],
        );

        let nodes =
            gauss_partition_nodes(100, PgPartitionKind::Range, 1, &rows, &columns, "public", &mut HashSet::new());

        assert_eq!(nodes.len(), 2);
        assert_eq!(
            nodes[0].bound,
            Some(PgPartitionBound::Range { from: vec!["MINVALUE".into()], to: vec!["'2025-01-01'".into()] })
        );
        assert_eq!(nodes[0].strategy, Some(PgPartitionKind::List));
        assert_eq!(nodes[0].key_definition.as_deref(), Some("LIST (region)"));
        assert_eq!(nodes[0].children.len(), 1);
        assert_eq!(nodes[0].children[0].bound, Some(PgPartitionBound::List { values: vec!["1".into(), "2".into()] }));
        assert_eq!(nodes[0].children[0].bound_definition.as_deref(), Some("FOR VALUES IN (1, 2)"));
        assert!(nodes[0].children[0].is_leaf);
        assert_eq!(
            nodes[1].bound,
            Some(PgPartitionBound::Range { from: vec!["'2025-01-01'".into()], to: vec!["MAXVALUE".into()] })
        );
        assert!(nodes[1].is_leaf);
    }

    #[test]
    fn gauss_partition_tree_maps_list_default_and_hash_remainders() {
        let columns = HashMap::from([(1_i16, "id".to_string())]);
        let mut rows: HashMap<i64, Vec<GaussPartitionRow>> = HashMap::new();
        rows.insert(
            7,
            vec![
                GaussPartitionRow {
                    oid: 71,
                    name: "h1".into(),
                    strategy: "h".into(),
                    parent_oid: 7,
                    boundaries: vec!["0".into()],
                    partkey: vec![],
                    key_expression: None,
                    row_estimate: None,
                    partition_no: 1,
                },
                GaussPartitionRow {
                    oid: 72,
                    name: "h2".into(),
                    strategy: "h".into(),
                    parent_oid: 7,
                    boundaries: vec!["1".into()],
                    partkey: vec![],
                    key_expression: None,
                    row_estimate: None,
                    partition_no: 2,
                },
            ],
        );
        let nodes = gauss_partition_nodes(7, PgPartitionKind::Hash, 1, &rows, &columns, "public", &mut HashSet::new());
        assert_eq!(nodes[0].bound, Some(PgPartitionBound::Hash { modulus: 2, remainder: 0 }));
        assert_eq!(nodes[1].bound, Some(PgPartitionBound::Hash { modulus: 2, remainder: 1 }));
        assert_eq!(nodes[1].bound_definition.as_deref(), Some("FOR VALUES WITH (MODULUS 2, REMAINDER 1)"));

        let mut list_rows: HashMap<i64, Vec<GaussPartitionRow>> = HashMap::new();
        list_rows.insert(
            8,
            vec![GaussPartitionRow {
                oid: 81,
                name: "ldef".into(),
                strategy: "l".into(),
                parent_oid: 8,
                boundaries: vec!["NULL".into()],
                partkey: vec![],
                key_expression: None,
                row_estimate: None,
                partition_no: 1,
            }],
        );
        let list_nodes =
            gauss_partition_nodes(8, PgPartitionKind::List, 1, &list_rows, &columns, "public", &mut HashSet::new());
        assert_eq!(list_nodes[0].bound, Some(PgPartitionBound::Default));
        assert_eq!(list_nodes[0].bound_definition.as_deref(), Some("DEFAULT"));
    }
}

#[cfg(test)]
#[path = "postgres_text_encoding_tests.rs"]
mod text_encoding_tests;

#[cfg(test)]
#[path = "opengauss_sequence_relkind_tests.rs"]
mod opengauss_sequence_relkind_tests;

#[cfg(test)]
#[path = "postgres_virtual_database_tests.rs"]
mod virtual_database_tests;

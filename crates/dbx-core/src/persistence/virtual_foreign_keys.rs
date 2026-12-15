//! Client-side virtual foreign key rules persisted inside `editor_settings.virtualForeignKeys`.
//!
//! Mirrors the TypeScript schema and ShardingSphere shard-pattern semantics in
//! `apps/desktop/src/lib/dataGrid/virtualForeignKeys.ts` and
//! `apps/desktop/src/lib/dataGrid/virtualForeignKeyPatterns.ts` so rules created
//! or managed via `dbx-mcp` round-trip losslessly with the DBX UI.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::models::connection::{DatabaseConnectionInfo, DatabaseType, IdentifierCase};

pub const VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH: usize = 200;
pub const VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN: usize = 4096;
pub const VIRTUAL_FK_MAX_PATTERN_WILDCARDS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualForeignKeyEndpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualForeignKeyRule {
    pub id: String,
    pub connection_id: String,
    pub source: VirtualForeignKeyEndpoint,
    pub target: VirtualForeignKeyEndpoint,
    #[serde(default)]
    pub bidirectional: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableVirtualForeignKeyRule {
    pub source: VirtualForeignKeyEndpoint,
    pub target: VirtualForeignKeyEndpoint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bidirectional: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualForeignKeyListFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertVirtualForeignKeysResult {
    pub added: usize,
    pub updated: usize,
    pub upgraded: usize,
    pub total_rules: usize,
    pub rules: Vec<VirtualForeignKeyRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteVirtualForeignKeysResult {
    pub removed_count: usize,
    pub removed_ids: Vec<String>,
    pub remaining_count: usize,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct VirtualForeignKeyCaseOptions<'a> {
    pub db_type: Option<DatabaseType>,
    pub database_info: Option<&'a DatabaseConnectionInfo>,
}

pub fn is_identifier_case_sensitive(options: VirtualForeignKeyCaseOptions<'_>) -> bool {
    if options.db_type.is_none() && options.database_info.is_none() {
        return true;
    }
    if let Some(info) = options.database_info {
        if info.quoted_identifier_case == Some(IdentifierCase::Mixed)
            || info.unquoted_identifier_case == Some(IdentifierCase::Mixed)
        {
            return true;
        }
        if let Some(collation) = info.server_collation.as_deref() {
            let upper = collation.to_ascii_uppercase();
            if upper.split('_').any(|part| part == "CS" || part == "BIN") {
                return true;
            }
        }
    }
    if let Some(db_type) = options.db_type {
        let serialized = serde_json::to_value(db_type)
            .ok()
            .and_then(|value| value.as_str().map(str::to_ascii_lowercase))
            .unwrap_or_default();
        if matches!(
            serialized.as_str(),
            "mysql"
                | "mariadb"
                | "tidb"
                | "oceanbase"
                | "polardb-mysql"
                | "doris"
                | "starrocks"
                | "sqlite"
                | "sqlserver"
                | "duckdb"
                | "access"
        ) {
            return false;
        }
    }
    true
}

fn trim_optional(value: Option<&str>) -> Option<String> {
    value.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned)
}

fn identifier_key(value: Option<&str>, case_sensitive: bool) -> String {
    let trimmed = value.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return String::new();
    }
    if case_sensitive {
        trimmed.to_string()
    } else {
        trimmed.to_lowercase()
    }
}

#[derive(Debug, Clone)]
enum ShardPatternToken {
    Literal(String),
    Range { min: u64, max: u64, pad_width: usize },
    Enum(Vec<String>),
    Wildcard,
}

#[derive(Debug, Clone)]
struct CompiledShardPattern {
    raw: String,
    is_pattern: bool,
    tokens: Vec<ShardPatternToken>,
}

fn parse_brace_expression(body: &str) -> Option<ShardPatternToken> {
    let trimmed = body.trim();
    if trimmed.is_empty() || trimmed.contains(['{', '}', '$', '*']) {
        return None;
    }

    if let Some(sep_idx) = trimmed.find("..") {
        if trimmed[sep_idx + 2..].contains("..") {
            return None;
        }
        let start_raw = trimmed[..sep_idx].trim();
        let end_raw = trimmed[sep_idx + 2..].trim();
        if start_raw.is_empty()
            || end_raw.is_empty()
            || !start_raw.bytes().all(|b| b.is_ascii_digit())
            || !end_raw.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let start = start_raw.parse::<u64>().ok()?;
        let end = end_raw.parse::<u64>().ok()?;
        let (min, max) = if start <= end { (start, end) } else { (end, start) };
        let span = max.checked_sub(min)?.checked_add(1)?;
        if span > VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN as u64 {
            return None;
        }
        let padded =
            (start_raw.len() > 1 && start_raw.starts_with('0')) || (end_raw.len() > 1 && end_raw.starts_with('0'));
        let pad_width = if padded { start_raw.len().max(end_raw.len()) } else { 0 };
        return Some(ShardPatternToken::Range { min, max, pad_width });
    }

    let mut values = Vec::new();
    let mut seen = HashSet::new();
    for raw_item in trimmed.split(',') {
        let item = raw_item.trim();
        if item.is_empty() {
            return None;
        }
        if seen.insert(item.to_string()) {
            values.push(item.to_string());
        }
        if values.len() > VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN {
            return None;
        }
    }
    if values.is_empty() {
        return None;
    }
    // Sort longest first for greedy matching consistency.
    values.sort_by(|a, b| b.len().cmp(&a.len()));
    Some(ShardPatternToken::Enum(values))
}

fn compile_shard_pattern(pattern: &str) -> Option<CompiledShardPattern> {
    let raw = pattern.trim();
    if raw.is_empty() {
        return None;
    }

    let mut tokens = Vec::new();
    let mut literal_buf = String::new();
    let mut placeholder_count = 0usize;
    let mut wildcard_count = 0usize;
    let mut has_non_wildcard = false;

    let bytes = raw.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        let is_arrow = raw[idx..].starts_with("$->{");
        let is_dollar = !is_arrow && raw[idx..].starts_with("${");
        if is_arrow || is_dollar {
            if !literal_buf.is_empty() {
                tokens.push(ShardPatternToken::Literal(std::mem::take(&mut literal_buf)));
            }
            let open_len = if is_arrow { 4 } else { 2 };
            let close_rel = raw[idx + open_len..].find('}')?;
            let close_idx = idx + open_len + close_rel;
            let body = &raw[idx + open_len..close_idx];
            let token = parse_brace_expression(body)?;
            tokens.push(token);
            placeholder_count += 1;
            has_non_wildcard = true;
            idx = close_idx + 1;
            continue;
        }

        let ch = raw[idx..].chars().next()?;
        if ch == '{' || ch == '}' {
            return None;
        }
        if ch == '*' {
            if !literal_buf.is_empty() {
                tokens.push(ShardPatternToken::Literal(std::mem::take(&mut literal_buf)));
                has_non_wildcard = true;
            }
            if !matches!(tokens.last(), Some(ShardPatternToken::Wildcard)) {
                wildcard_count += 1;
                if wildcard_count > VIRTUAL_FK_MAX_PATTERN_WILDCARDS {
                    return None;
                }
                tokens.push(ShardPatternToken::Wildcard);
                placeholder_count += 1;
            }
            idx += 1;
            continue;
        }

        literal_buf.push(ch);
        idx += ch.len_utf8();
    }

    if !literal_buf.is_empty() {
        tokens.push(ShardPatternToken::Literal(literal_buf));
        has_non_wildcard = true;
    }

    if !has_non_wildcard {
        return None;
    }

    Some(CompiledShardPattern { raw: raw.to_string(), is_pattern: placeholder_count > 0, tokens })
}

pub fn is_valid_shard_pattern(pattern: &str) -> bool {
    compile_shard_pattern(pattern).is_some()
}

fn match_tokens_at(tokens: &[ShardPatternToken], text: &str, case_sensitive: bool) -> bool {
    let Some((first, rest)) = tokens.split_first() else {
        return text.is_empty();
    };
    match first {
        ShardPatternToken::Literal(lit) => {
            if case_sensitive {
                text.strip_prefix(lit.as_str()).is_some_and(|rem| match_tokens_at(rest, rem, true))
            } else {
                let lit_lower = lit.to_lowercase();
                text.strip_prefix(&lit_lower).is_some_and(|rem| match_tokens_at(rest, rem, false))
            }
        }
        ShardPatternToken::Range { min, max, pad_width } => {
            let max_digits = text.bytes().take_while(|b| b.is_ascii_digit()).count();
            if max_digits == 0 {
                return false;
            }
            if *pad_width > 0 {
                if max_digits < *pad_width {
                    return false;
                }
                let seg = &text[..*pad_width];
                if let Ok(num) = seg.parse::<u64>() {
                    if num >= *min && num <= *max && match_tokens_at(rest, &text[*pad_width..], case_sensitive) {
                        return true;
                    }
                }
                return false;
            }
            for len in 1..=max_digits {
                let seg = &text[..len];
                if len > 1 && seg.starts_with('0') {
                    break;
                }
                if let Ok(num) = seg.parse::<u64>() {
                    if num >= *min && num <= *max && match_tokens_at(rest, &text[len..], case_sensitive) {
                        return true;
                    }
                }
            }
            false
        }
        ShardPatternToken::Enum(values) => {
            for candidate in values {
                if case_sensitive {
                    if let Some(rem) = text.strip_prefix(candidate.as_str()) {
                        if match_tokens_at(rest, rem, true) {
                            return true;
                        }
                    }
                } else {
                    let cand_lower = candidate.to_lowercase();
                    if let Some(rem) = text.strip_prefix(&cand_lower) {
                        if match_tokens_at(rest, rem, false) {
                            return true;
                        }
                    }
                }
            }
            false
        }
        ShardPatternToken::Wildcard => {
            for (byte_idx, _) in text.char_indices() {
                if match_tokens_at(rest, &text[byte_idx..], case_sensitive) {
                    return true;
                }
            }
            match_tokens_at(rest, "", case_sensitive)
        }
    }
}

pub fn match_shard_pattern(pattern: &str, concrete_name: &str, case_sensitive: bool) -> bool {
    let trimmed = concrete_name.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Some(compiled) = compile_shard_pattern(pattern) else {
        return false;
    };
    if !compiled.is_pattern {
        return if case_sensitive {
            compiled.raw == trimmed
        } else {
            compiled.raw.to_lowercase() == trimmed.to_lowercase()
        };
    }
    if case_sensitive {
        match_tokens_at(&compiled.tokens, trimmed, true)
    } else {
        let lower = trimmed.to_lowercase();
        match_tokens_at(&compiled.tokens, &lower, false)
    }
}

fn slugify_rule_id_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut prev_underscore = false;
    for ch in value.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }
    out.trim_matches('_').to_string()
}

fn endpoint_key(endpoint: &VirtualForeignKeyEndpoint, case_sensitive: bool) -> String {
    let cols = endpoint
        .columns
        .iter()
        .map(|col| identifier_key(Some(col), case_sensitive))
        .collect::<Vec<_>>()
        .join("\u{0001}");
    [
        identifier_key(endpoint.database.as_deref(), case_sensitive),
        identifier_key(endpoint.schema.as_deref(), case_sensitive),
        identifier_key(Some(&endpoint.table), case_sensitive),
        cols,
    ]
    .join("\u{0000}")
}

fn table_key(endpoint: &VirtualForeignKeyEndpoint, case_sensitive: bool) -> String {
    [
        identifier_key(endpoint.database.as_deref(), case_sensitive),
        identifier_key(endpoint.schema.as_deref(), case_sensitive),
        identifier_key(Some(&endpoint.table), case_sensitive),
    ]
    .join("\u{0000}")
}

fn pair_signature(
    source: &VirtualForeignKeyEndpoint,
    target: &VirtualForeignKeyEndpoint,
    case_sensitive: bool,
) -> String {
    let mut pairs = source
        .columns
        .iter()
        .zip(target.columns.iter())
        .map(|(s, t)| {
            format!("{}\u{0000}{}", identifier_key(Some(s), case_sensitive), identifier_key(Some(t), case_sensitive))
        })
        .collect::<Vec<_>>();
    pairs.sort();
    let mut parts = Vec::with_capacity(2 + pairs.len());
    parts.push(table_key(source, case_sensitive));
    parts.push(table_key(target, case_sensitive));
    parts.extend(pairs);
    parts.join("\u{0001}")
}

fn rules_same_direction(
    left_source: &VirtualForeignKeyEndpoint,
    left_target: &VirtualForeignKeyEndpoint,
    right_source: &VirtualForeignKeyEndpoint,
    right_target: &VirtualForeignKeyEndpoint,
    case_sensitive: bool,
) -> bool {
    pair_signature(left_source, left_target, case_sensitive)
        == pair_signature(right_source, right_target, case_sensitive)
}

fn rules_reversed(
    left_source: &VirtualForeignKeyEndpoint,
    left_target: &VirtualForeignKeyEndpoint,
    right_source: &VirtualForeignKeyEndpoint,
    right_target: &VirtualForeignKeyEndpoint,
    case_sensitive: bool,
) -> bool {
    pair_signature(left_source, left_target, case_sensitive)
        == pair_signature(right_target, right_source, case_sensitive)
}

fn is_self_reference(
    source: &VirtualForeignKeyEndpoint,
    target: &VirtualForeignKeyEndpoint,
    case_sensitive: bool,
) -> bool {
    if table_key(source, case_sensitive) != table_key(target, case_sensitive) {
        return false;
    }
    if source.columns.is_empty() || source.columns.len() != target.columns.len() {
        return false;
    }
    source
        .columns
        .iter()
        .zip(target.columns.iter())
        .all(|(s, t)| identifier_key(Some(s), case_sensitive) == identifier_key(Some(t), case_sensitive))
}

fn has_duplicate_columns(endpoint: &VirtualForeignKeyEndpoint, case_sensitive: bool) -> bool {
    let mut seen = HashSet::new();
    for col in &endpoint.columns {
        let key = identifier_key(Some(col), case_sensitive);
        if key.is_empty() || !seen.insert(key) {
            return true;
        }
    }
    false
}

/// Deterministic FNV-1a 32-bit ID matching TypeScript `createVirtualForeignKeyRuleId`.
pub fn create_virtual_foreign_key_rule_id(
    connection_id: &str,
    source: &VirtualForeignKeyEndpoint,
    target: &VirtualForeignKeyEndpoint,
) -> String {
    let raw = format!("{}::{}=>{}", connection_id.trim(), endpoint_key(source, true), endpoint_key(target, true));
    let mut hash: u32 = 0x811c9dc5;
    for unit in raw.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x01000193);
    }
    let hex = format!("{hash:08x}");
    let source_table_slug = slugify_rule_id_segment(&source.table);
    let source_cols_slug = source.columns.iter().map(|c| slugify_rule_id_segment(c)).collect::<Vec<_>>().join("_");
    let target_table_slug = slugify_rule_id_segment(&target.table);
    let target_cols_slug = target.columns.iter().map(|c| slugify_rule_id_segment(c)).collect::<Vec<_>>().join("_");
    let full = format!("vfk_{hex}_{source_table_slug}_{source_cols_slug}_{target_table_slug}_{target_cols_slug}");
    full.chars().take(96).collect()
}

pub fn format_virtual_foreign_key_endpoint(endpoint: &VirtualForeignKeyEndpoint) -> String {
    let scope = [endpoint.database.as_deref(), endpoint.schema.as_deref()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(".");
    let cols = if endpoint.columns.len() > 1 {
        format!("({})", endpoint.columns.join(", "))
    } else {
        endpoint.columns.first().cloned().unwrap_or_default()
    };
    let base = format!("{}.{cols}", endpoint.table);
    if scope.is_empty() {
        base
    } else {
        format!("{scope}.{base}")
    }
}

pub fn validate_and_normalize_endpoint(
    endpoint: &VirtualForeignKeyEndpoint,
    label: &str,
) -> Result<VirtualForeignKeyEndpoint, String> {
    let table =
        trim_optional(Some(&endpoint.table)).ok_or_else(|| format!("{label}.table must be a non-empty string"))?;
    if !is_valid_shard_pattern(&table) {
        return Err(format!("{label}.table has an invalid shard pattern: \"{table}\""));
    }
    let database = trim_optional(endpoint.database.as_deref());
    if let Some(db) = database.as_deref() {
        if !is_valid_shard_pattern(db) {
            return Err(format!("{label}.database has an invalid shard pattern: \"{db}\""));
        }
    }
    let schema = trim_optional(endpoint.schema.as_deref());
    if let Some(sch) = schema.as_deref() {
        if !is_valid_shard_pattern(sch) {
            return Err(format!("{label}.schema has an invalid shard pattern: \"{sch}\""));
        }
    }
    if endpoint.columns.is_empty() {
        return Err(format!("{label}.columns must be a non-empty array of column names"));
    }
    let mut columns = Vec::with_capacity(endpoint.columns.len());
    for col in &endpoint.columns {
        let trimmed =
            trim_optional(Some(col)).ok_or_else(|| format!("{label}.columns must not contain empty column names"))?;
        columns.push(trimmed);
    }
    Ok(VirtualForeignKeyEndpoint { database, schema, table, columns })
}

pub fn validate_portable_rule(
    rule: &PortableVirtualForeignKeyRule,
    index: usize,
    options: VirtualForeignKeyCaseOptions<'_>,
) -> Result<(VirtualForeignKeyEndpoint, VirtualForeignKeyEndpoint, bool, Option<String>), String> {
    let prefix = format!("Rule #{}", index + 1);
    let source = validate_and_normalize_endpoint(&rule.source, &format!("{prefix}.source"))?;
    let target = validate_and_normalize_endpoint(&rule.target, &format!("{prefix}.target"))?;
    let case_sensitive = is_identifier_case_sensitive(options);
    if source.columns.len() != target.columns.len() {
        return Err(format!(
            "{prefix} must have the same number of source ({}) and target ({}) columns",
            source.columns.len(),
            target.columns.len()
        ));
    }
    if has_duplicate_columns(&source, case_sensitive) {
        return Err(format!("{prefix}.source contains duplicate columns"));
    }
    if has_duplicate_columns(&target, case_sensitive) {
        return Err(format!("{prefix}.target contains duplicate columns"));
    }
    if is_self_reference(&source, &target, case_sensitive) {
        return Err(format!("{prefix} references the exact same column(s) on both ends"));
    }
    let bidirectional = rule.bidirectional.unwrap_or(true);
    let note = trim_optional(rule.note.as_deref())
        .map(|text| text.chars().take(VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH).collect::<String>());
    Ok((source, target, bidirectional, note))
}

pub fn endpoint_matches_filter(
    endpoint: &VirtualForeignKeyEndpoint,
    filter: &VirtualForeignKeyListFilter,
    case_sensitive: bool,
) -> bool {
    if let Some(table_filter) = trim_optional(filter.table.as_deref()) {
        let matched = match_shard_pattern(&endpoint.table, &table_filter, case_sensitive)
            || match_shard_pattern(&table_filter, &endpoint.table, case_sensitive)
            || identifier_key(Some(&endpoint.table), case_sensitive)
                == identifier_key(Some(&table_filter), case_sensitive);
        if !matched {
            return false;
        }
    }
    if let Some(db_filter) = trim_optional(filter.database.as_deref()) {
        if let Some(ep_db) = endpoint.database.as_deref() {
            let matched = match_shard_pattern(ep_db, &db_filter, case_sensitive)
                || match_shard_pattern(&db_filter, ep_db, case_sensitive)
                || identifier_key(Some(ep_db), case_sensitive) == identifier_key(Some(&db_filter), case_sensitive);
            if !matched {
                return false;
            }
        }
    }
    if let Some(schema_filter) = trim_optional(filter.schema.as_deref()) {
        if let Some(ep_schema) = endpoint.schema.as_deref() {
            let matched = match_shard_pattern(ep_schema, &schema_filter, case_sensitive)
                || match_shard_pattern(&schema_filter, ep_schema, case_sensitive)
                || identifier_key(Some(ep_schema), case_sensitive)
                    == identifier_key(Some(&schema_filter), case_sensitive);
            if !matched {
                return false;
            }
        }
    }
    true
}

pub fn extract_virtual_foreign_keys_from_editor_settings(
    settings: Option<&serde_json::Value>,
) -> Vec<VirtualForeignKeyRule> {
    let Some(array) = settings.and_then(|v| v.get("virtualForeignKeys")).and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut rules = Vec::new();
    for entry in array {
        if let Ok(mut rule) = serde_json::from_value::<VirtualForeignKeyRule>(entry.clone()) {
            let conn = rule.connection_id.trim().to_string();
            if conn.is_empty() {
                continue;
            }
            let Ok(source) = validate_and_normalize_endpoint(&rule.source, "source") else {
                continue;
            };
            let Ok(target) = validate_and_normalize_endpoint(&rule.target, "target") else {
                continue;
            };
            if source.columns.len() != target.columns.len() {
                continue;
            }
            let id = trim_optional(Some(&rule.id))
                .unwrap_or_else(|| create_virtual_foreign_key_rule_id(&conn, &source, &target));
            rule.id = id;
            rule.connection_id = conn;
            rule.source = source;
            rule.target = target;
            rule.note = trim_optional(rule.note.as_deref())
                .map(|text| text.chars().take(VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH).collect());
            rules.push(rule);
        }
    }
    rules
}

pub fn filter_rules_for_connection(
    all_rules: &[VirtualForeignKeyRule],
    connection_id: &str,
    filter: &VirtualForeignKeyListFilter,
    options: VirtualForeignKeyCaseOptions<'_>,
) -> Vec<VirtualForeignKeyRule> {
    let case_sensitive = is_identifier_case_sensitive(options);
    let has_filter = trim_optional(filter.database.as_deref()).is_some()
        || trim_optional(filter.schema.as_deref()).is_some()
        || trim_optional(filter.table.as_deref()).is_some();
    all_rules
        .iter()
        .filter(|rule| rule.connection_id == connection_id)
        .filter(|rule| {
            !has_filter
                || endpoint_matches_filter(&rule.source, filter, case_sensitive)
                || endpoint_matches_filter(&rule.target, filter, case_sensitive)
        })
        .cloned()
        .collect()
}

pub fn apply_virtual_foreign_key_upserts(
    existing: &[VirtualForeignKeyRule],
    connection_id: &str,
    incoming: &[PortableVirtualForeignKeyRule],
    options: VirtualForeignKeyCaseOptions<'_>,
) -> Result<(Vec<VirtualForeignKeyRule>, UpsertVirtualForeignKeysResult), String> {
    let connection_id = connection_id.trim();
    if connection_id.is_empty() {
        return Err("connection_id must not be empty".to_string());
    }
    if incoming.is_empty() {
        return Err("At least one virtual foreign key rule is required".to_string());
    }
    // Validate the whole batch upfront so partial writes never occur.
    let mut validated = Vec::with_capacity(incoming.len());
    for (index, item) in incoming.iter().enumerate() {
        validated.push(validate_portable_rule(item, index, options)?);
    }

    let case_sensitive = is_identifier_case_sensitive(options);
    let mut next = existing.to_vec();
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut upgraded = 0usize;
    let mut affected_ids = Vec::new();

    for (source, target, bidirectional, note) in validated {
        let match_idx = next.iter().position(|rule| {
            rule.connection_id == connection_id
                && (rules_same_direction(&rule.source, &rule.target, &source, &target, case_sensitive)
                    || rules_reversed(&rule.source, &rule.target, &source, &target, case_sensitive))
        });

        match match_idx {
            None => {
                let id = create_virtual_foreign_key_rule_id(connection_id, &source, &target);
                affected_ids.push(id.clone());
                next.push(VirtualForeignKeyRule {
                    id,
                    connection_id: connection_id.to_string(),
                    source,
                    target,
                    bidirectional,
                    note,
                });
                added += 1;
            }
            Some(index) => {
                let current = &mut next[index];
                let reversed = rules_reversed(&current.source, &current.target, &source, &target, case_sensitive);
                let next_bidirectional = if reversed { true } else { bidirectional };
                let next_note = note.or_else(|| current.note.clone());
                let upgraded_now = reversed && !current.bidirectional;
                let changed = next_bidirectional != current.bidirectional || next_note != current.note;
                current.bidirectional = next_bidirectional;
                current.note = next_note;
                if upgraded_now {
                    upgraded += 1;
                } else if changed {
                    updated += 1;
                }
                affected_ids.push(current.id.clone());
            }
        }
    }

    let connection_rules = next.iter().filter(|rule| rule.connection_id == connection_id).cloned().collect::<Vec<_>>();
    let result_rules = affected_ids
        .into_iter()
        .filter_map(|id| connection_rules.iter().find(|rule| rule.id == id).cloned())
        .collect::<Vec<_>>();
    let total_rules = connection_rules.len();
    Ok((next, UpsertVirtualForeignKeysResult { added, updated, upgraded, total_rules, rules: result_rules }))
}

pub fn apply_virtual_foreign_key_deletes(
    existing: &[VirtualForeignKeyRule],
    connection_id: &str,
    ids: Option<&[String]>,
    clear_all: bool,
) -> Result<(Vec<VirtualForeignKeyRule>, DeleteVirtualForeignKeysResult), String> {
    let connection_id = connection_id.trim();
    if connection_id.is_empty() {
        return Err("connection_id must not be empty".to_string());
    }
    let id_set: HashSet<String> =
        ids.unwrap_or(&[]).iter().map(|id| id.trim()).filter(|id| !id.is_empty()).map(ToOwned::to_owned).collect();
    if !clear_all && id_set.is_empty() {
        return Err("Provide non-empty ids or set clear_all to true".to_string());
    }

    let mut next = Vec::with_capacity(existing.len());
    let mut removed_ids = Vec::new();
    for rule in existing {
        if rule.connection_id == connection_id && (clear_all || id_set.contains(&rule.id)) {
            removed_ids.push(rule.id.clone());
        } else {
            next.push(rule.clone());
        }
    }
    let remaining_count = next.iter().filter(|rule| rule.connection_id == connection_id).count();
    let result = DeleteVirtualForeignKeysResult { removed_count: removed_ids.len(), removed_ids, remaining_count };
    Ok((next, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_matches_shardingsphere_and_wildcard_patterns() {
        assert!(is_valid_shard_pattern("t_order_${0..15}"));
        assert!(is_valid_shard_pattern("t_order_$->{00..15}"));
        assert!(is_valid_shard_pattern("t_order_${2024,2025}"));
        assert!(is_valid_shard_pattern("t_order_*"));
        assert!(!is_valid_shard_pattern("*"));
        assert!(!is_valid_shard_pattern("t_order_${0..15"));
        assert!(!is_valid_shard_pattern("t_order_${0..5000}"));
        assert!(!is_valid_shard_pattern("t_order_${}"));

        assert!(match_shard_pattern("t_order_${0..15}", "t_order_7", true));
        assert!(!match_shard_pattern("t_order_${0..15}", "t_order_16", true));
        assert!(!match_shard_pattern("t_order_${0..15}", "t_order_07", true));
        assert!(match_shard_pattern("t_order_$->{00..15}", "t_order_07", true));
        assert!(match_shard_pattern("t_order_${us,eu}", "T_ORDER_EU", false));
        assert!(!match_shard_pattern("t_order_${us,eu}", "T_ORDER_EU", true));
        assert!(match_shard_pattern("t_order_*", "t_order_2025_03", true));
    }

    #[test]
    fn rule_id_matches_typescript_fnv1a_contract() {
        let source = VirtualForeignKeyEndpoint {
            database: Some("app".into()),
            schema: Some("public".into()),
            table: "orders".into(),
            columns: vec!["customer_id".into()],
        };
        let target = VirtualForeignKeyEndpoint {
            database: Some("app".into()),
            schema: Some("public".into()),
            table: "customers".into(),
            columns: vec!["id".into()],
        };
        let id = create_virtual_foreign_key_rule_id("conn-1", &source, &target);
        assert!(id.starts_with("vfk_"));
        assert!(id.ends_with("_orders_customer_id_customers_id"));

        // ShardingSphere pattern slug is sanitized cleanly without braces or dollars
        let sharded = VirtualForeignKeyEndpoint {
            database: Some("ds_${0..3}".into()),
            schema: None,
            table: "t_order_${0..15}".into(),
            columns: vec!["user_id".into()],
        };
        let sharded_id = create_virtual_foreign_key_rule_id("conn-1", &sharded, &target);
        assert!(!sharded_id.contains('{') && !sharded_id.contains('$'));
    }

    #[test]
    fn upserts_filters_and_deletes_rules_with_connection_isolation() {
        let mysql_opts = VirtualForeignKeyCaseOptions { db_type: Some(DatabaseType::Mysql), database_info: None };
        let (after_add, res) = apply_virtual_foreign_key_upserts(
            &[],
            "mysql-1",
            &[PortableVirtualForeignKeyRule {
                source: VirtualForeignKeyEndpoint {
                    database: Some("ds_${0..3}".into()),
                    schema: None,
                    table: "t_order_${0..15}".into(),
                    columns: vec!["tenant_id".into(), "order_id".into()],
                },
                target: VirtualForeignKeyEndpoint {
                    database: Some("ds_${0..3}".into()),
                    schema: None,
                    table: "t_order_item_${0..15}".into(),
                    columns: vec!["tenant_id".into(), "order_id".into()],
                },
                bidirectional: Some(false),
                note: Some("Binding tables".into()),
            }],
            mysql_opts,
        )
        .unwrap();
        assert_eq!(res.added, 1);
        assert_eq!(res.total_rules, 1);
        let rule_id = res.rules[0].id.clone();

        // Filter by concrete shard name matches the ShardingSphere rule
        let filtered = filter_rules_for_connection(
            &after_add,
            "mysql-1",
            &VirtualForeignKeyListFilter {
                database: Some("ds_2".into()),
                schema: None,
                table: Some("t_order_7".into()),
            },
            mysql_opts,
        );
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, rule_id);

        // Reversed upsert upgrades to bidirectional
        let (after_upgrade, upgrade_res) = apply_virtual_foreign_key_upserts(
            &after_add,
            "mysql-1",
            &[PortableVirtualForeignKeyRule {
                source: VirtualForeignKeyEndpoint {
                    database: Some("DS_${0..3}".into()),
                    schema: None,
                    table: "T_ORDER_ITEM_${0..15}".into(),
                    columns: vec!["ORDER_ID".into(), "TENANT_ID".into()],
                },
                target: VirtualForeignKeyEndpoint {
                    database: Some("DS_${0..3}".into()),
                    schema: None,
                    table: "T_ORDER_${0..15}".into(),
                    columns: vec!["ORDER_ID".into(), "TENANT_ID".into()],
                },
                bidirectional: Some(false),
                note: None,
            }],
            mysql_opts,
        )
        .unwrap();
        assert_eq!(upgrade_res.upgraded, 1);
        assert!(after_upgrade[0].bidirectional);

        // Delete scoped to another connection must not touch mysql-1
        let (still_there, other_del) = apply_virtual_foreign_key_deletes(
            &after_upgrade,
            "other-conn",
            Some(std::slice::from_ref(&rule_id)),
            false,
        )
        .unwrap();
        assert_eq!(other_del.removed_count, 0);
        assert_eq!(still_there.len(), 1);

        // Delete on owning connection removes it
        let (after_del, del_res) =
            apply_virtual_foreign_key_deletes(&after_upgrade, "mysql-1", Some(std::slice::from_ref(&rule_id)), false)
                .unwrap();
        assert_eq!(del_res.removed_count, 1);
        assert_eq!(del_res.remaining_count, 0);
        assert!(after_del.is_empty());
    }
}

//! Target-version compatibility adaptation for MySQL / MariaDB schema sync DDL.
//!
//! When comparing a newer MySQL server (e.g. 8.0) against an older target (e.g. 5.7, 5.6,
//! early 8.0, or MariaDB), source DDL and metadata can contain collations, charsets, and
//! clauses the target server rejects. This module parses the target server version safely
//! (distinguishing MySQL vs MariaDB and ignoring spoofed banners from OceanBase, TiDB,
//! StarRocks, Doris, etc.), rewrites or omits unsupported clauses via token spans so string
//! literals, comments, and quoted identifiers are never corrupted, and produces both inline
//! SQL `-- Compatibility` notes and structured warnings.

use serde::{Deserialize, Serialize};
use sqlparser::dialect::MySqlDialect;
use sqlparser::tokenizer::{Location, Token, TokenWithSpan, Tokenizer};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MysqlServerFlavor {
    Mysql,
    MariaDb,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MysqlServerVersion {
    pub flavor: MysqlServerFlavor,
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl MysqlServerVersion {
    pub fn at_least(&self, major: u32, minor: u32, patch: u32) -> bool {
        (self.major, self.minor, self.patch) >= (major, minor, patch)
    }

    pub fn display_label(&self) -> String {
        let product = match self.flavor {
            MysqlServerFlavor::Mysql => "MySQL",
            MysqlServerFlavor::MariaDb => "MariaDB",
        };
        format!("{product} {}.{}.{}", self.major, self.minor, self.patch)
    }

    /// UCA 9.0.0 `*_0900_*` collations (MySQL 8.0.0+; not in MariaDB).
    pub fn supports_uca_0900_collations(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 0)
    }

    /// `utf8mb4_0900_bin` (MySQL 8.0.17+).
    pub fn supports_utf8mb4_0900_bin(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 17)
    }

    /// MariaDB UCA 14.0.0 `*_uca1400_*` collations (MariaDB 10.10.0+; not in MySQL).
    pub fn supports_uca1400_collations(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::MariaDb) && self.at_least(10, 10, 0)
    }

    /// `utf8mb3_*` collation names (MySQL 8.0.30+, MariaDB 10.6.0+).
    /// MySQL 5.7 accepts `CHARSET=utf8mb3` as an alias, but rejects `COLLATE utf8mb3_general_ci`.
    pub fn supports_utf8mb3_collation_names(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(8, 0, 30),
            MysqlServerFlavor::MariaDb => self.at_least(10, 6, 0),
        }
    }

    /// Canonical `utf8mb3` charset name (MySQL 8.0.0+, MariaDB 10.6.0+).
    pub fn supports_utf8mb3_charset_name(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(8, 0, 0),
            MysqlServerFlavor::MariaDb => self.at_least(10, 6, 0),
        }
    }

    /// `*_unicode_520_ci` collations (MySQL 5.6.1+, MariaDB 10.0.1+).
    pub fn supports_unicode_520_collations(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(5, 6, 1),
            MysqlServerFlavor::MariaDb => self.at_least(10, 0, 1),
        }
    }

    /// `INVISIBLE` / `VISIBLE` index visibility (MySQL 8.0.0+; MariaDB uses `IGNORED`).
    pub fn supports_index_visibility(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 0)
    }

    /// `INVISIBLE` column modifier (MySQL 8.0.23+, MariaDB 10.3.3+).
    pub fn supports_invisible_columns(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(8, 0, 23),
            MysqlServerFlavor::MariaDb => self.at_least(10, 3, 3),
        }
    }

    /// Explicit `VISIBLE` keyword on columns (MySQL 8.0.23+ only; MariaDB rejects `VISIBLE`).
    pub fn supports_column_visible_keyword(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 23)
    }

    /// Parenthesized expression defaults `DEFAULT (expr)` (MySQL 8.0.13+, MariaDB 10.2.1+).
    pub fn supports_expression_defaults(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(8, 0, 13),
            MysqlServerFlavor::MariaDb => self.at_least(10, 2, 1),
        }
    }

    /// Functional index key parts `KEY idx ((expr))` (MySQL 8.0.13+; not in MariaDB).
    pub fn supports_functional_indexes(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 13)
    }

    /// Spatial `SRID <n>` column modifier (MySQL 8.0.3+; not in MariaDB).
    pub fn supports_srid_attribute(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 3)
    }

    /// `CHECK (...) [ENFORCED | NOT ENFORCED]` syntax (MySQL 8.0.16+; MariaDB enforces CHECK without keywords).
    pub fn supports_check_enforced_clause(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 16)
    }

    /// Whether `CHECK (...)` constraints are actually enforced at runtime.
    pub fn enforces_check_constraints(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(8, 0, 16),
            MysqlServerFlavor::MariaDb => self.at_least(10, 2, 1),
        }
    }

    /// `ENCRYPTION='Y'|'N'` table option (MySQL 5.7.11+; MariaDB uses `ENCRYPTED=YES|NO`).
    pub fn supports_table_encryption_option(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(5, 7, 11)
    }

    /// `SECONDARY_ENGINE` table option (MySQL 8.0.13+).
    pub fn supports_secondary_engine_option(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 13)
    }

    /// `ENGINE_ATTRIBUTE` / `SECONDARY_ENGINE_ATTRIBUTE` table option (MySQL 8.0.21+).
    pub fn supports_engine_attribute_option(&self) -> bool {
        matches!(self.flavor, MysqlServerFlavor::Mysql) && self.at_least(8, 0, 21)
    }

    /// `JSON` data type (MySQL 5.7.8+, MariaDB 10.2.7+).
    pub fn supports_json_type(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(5, 7, 8),
            MysqlServerFlavor::MariaDb => self.at_least(10, 2, 7),
        }
    }

    /// `GENERATED ALWAYS AS (...)` columns (MySQL 5.7.6+, MariaDB 10.2.1+).
    pub fn supports_generated_columns(&self) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => self.at_least(5, 7, 6),
            MysqlServerFlavor::MariaDb => self.at_least(10, 2, 1),
        }
    }

    /// MySQL `/*!NNNNN ... */` versioned comment execution check.
    /// MariaDB ignores MySQL-specific `/*!80000 ... */` features unless prefixed with `/*!M`.
    pub fn executes_mysql_versioned_comment(&self, version_num: u32) -> bool {
        match self.flavor {
            MysqlServerFlavor::Mysql => {
                let server_num = self.major * 10_000 + self.minor * 100 + self.patch;
                server_num >= version_num
            }
            MysqlServerFlavor::MariaDb => version_num < 80_000,
        }
    }
}

/// Structured compatibility warning emitted when adapting sync SQL to an older target version.
/// Matches the frontend `CompatibilityWarning` shape so the existing warnings UI can render it directly.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SchemaSyncVersionCompatibilityWarning {
    pub table: String,
    pub column: String,
    pub source_type: String,
    pub target_type: String,
    pub risk: String,
    pub message: String,
}

#[derive(Debug, Default)]
pub struct VersionCompatReport {
    pub comments: Vec<String>,
    pub warnings: Vec<SchemaSyncVersionCompatibilityWarning>,
    seen_comments: HashSet<String>,
    seen_warnings: HashSet<(String, String, String, String)>,
}

impl VersionCompatReport {
    #[allow(clippy::too_many_arguments)]
    pub fn push(
        &mut self,
        table: &str,
        column: &str,
        source_type: impl Into<String>,
        target_type: impl Into<String>,
        risk: &str,
        comment: String,
        message: String,
    ) {
        let source_type = source_type.into();
        let target_type = target_type.into();
        if self.seen_comments.insert(comment.clone()) {
            self.comments.push(comment);
        }
        let key = (table.to_string(), column.to_string(), source_type.clone(), target_type.clone());
        if self.seen_warnings.insert(key) {
            self.warnings.push(SchemaSyncVersionCompatibilityWarning {
                table: table.to_string(),
                column: column.to_string(),
                source_type,
                target_type,
                risk: risk.to_string(),
                message,
            });
        }
    }

    pub fn extend_from(&mut self, other: VersionCompatReport) {
        for comment in other.comments {
            if self.seen_comments.insert(comment.clone()) {
                self.comments.push(comment);
            }
        }
        for warning in other.warnings {
            let key = (
                warning.table.clone(),
                warning.column.clone(),
                warning.source_type.clone(),
                warning.target_type.clone(),
            );
            if self.seen_warnings.insert(key) {
                self.warnings.push(warning);
            }
        }
    }
}

/// MySQL-wire-compatible engines whose `SELECT VERSION()` banner starts with a spoofed
/// MySQL version (e.g. `5.7.25-OceanBase_CE-v4.2.1`, `5.7.25-TiDB-v7.5.1`, `5.7.99-Doris`,
/// `5.1.0` for StarRocks). Never downgrade DDL as if these were plain MySQL 5.x servers.
const NON_MYSQL_WIRE_MARKERS: &[&str] = &[
    "oceanbase",
    "tidb",
    "starrocks",
    "doris",
    "databend",
    "singlestore",
    "memsql",
    "manticore",
    "clickhouse",
    "mycat",
    "vitess",
    "dolt",
    "cockroach",
    "gaussdb",
    "kingbase",
];

fn parse_version_triple(segment: &str) -> Option<(u32, u32, u32)> {
    let digits = segment.trim().trim_start_matches('v').split(|c: char| !c.is_ascii_digit() && c != '.').next()?;
    let mut parts = digits.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = match parts.next() {
        Some(p) if !p.is_empty() => p.parse::<u32>().ok()?,
        _ => 0,
    };
    Some((major, minor, patch))
}

/// Parse a `SELECT VERSION()` string into a MySQL or MariaDB version.
/// Returns `None` for empty, unparseable, or non-MySQL wire-compatible engines
/// (OceanBase, TiDB, StarRocks, Doris, etc.).
pub fn parse_mysql_server_version(raw: &str) -> Option<MysqlServerVersion> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if NON_MYSQL_WIRE_MARKERS.iter().any(|marker| lower.contains(marker)) {
        return None;
    }

    if lower.contains("mariadb") {
        // MariaDB replication compatibility banners can start with `5.5.5-10.11.6-MariaDB`.
        let candidate = trimmed
            .strip_prefix("5.5.5-")
            .or_else(|| {
                lower
                    .find("mariadb")
                    .and_then(|pos| trimmed[..pos].trim_end_matches(['-', ' ', '/']).rsplit(['-', ' ']).next())
            })
            .unwrap_or(trimmed);
        let (major, minor, patch) = parse_version_triple(candidate)
            .or_else(|| parse_version_triple(trimmed.strip_prefix("5.5.5-").unwrap_or(trimmed)))?;
        return Some(MysqlServerVersion { flavor: MysqlServerFlavor::MariaDb, major, minor, patch });
    }

    let stripped = lower
        .strip_prefix("mysql ")
        .or_else(|| lower.strip_prefix("mysql/"))
        .map(|rest| &trimmed[trimmed.len() - rest.len()..])
        .unwrap_or(trimmed);
    let (major, minor, patch) = parse_version_triple(stripped)?;
    // `5.1.0` is the well-known placeholder MySQL handshake banner reported by StarRocks/Doris proxies.
    if (major, minor, patch) == (5, 1, 0) {
        return None;
    }
    Some(MysqlServerVersion { flavor: MysqlServerFlavor::Mysql, major, minor, patch })
}

pub fn adapt_charset_name(charset: &str, target: MysqlServerVersion) -> Option<String> {
    let trimmed = charset.trim();
    if trimmed.eq_ignore_ascii_case("utf8mb3") && !target.supports_utf8mb3_charset_name() {
        return Some("utf8".to_string());
    }
    None
}

pub fn is_collation_supported(collation: &str, target: MysqlServerVersion) -> bool {
    let lower = collation.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    if lower == "utf8mb4_0900_bin" {
        return target.supports_utf8mb4_0900_bin();
    }
    if lower.contains("_0900_") || lower.ends_with("_0900") {
        return target.supports_uca_0900_collations();
    }
    if lower.contains("_uca1400_") || lower.ends_with("_uca1400") {
        return target.supports_uca1400_collations();
    }
    if lower == "utf8mb3_tolower_ci" {
        return matches!(target.flavor, MysqlServerFlavor::Mysql) && target.at_least(8, 0, 0);
    }
    if lower.starts_with("utf8mb3_") {
        return target.supports_utf8mb3_collation_names();
    }
    if lower.ends_with("_unicode_520_ci") {
        return target.supports_unicode_520_collations();
    }
    true
}

fn collation_charset_prefix(lower_collation: &str) -> &str {
    lower_collation.split('_').next().unwrap_or("utf8mb4")
}

fn is_case_sensitive_or_bin_collation(lower_collation: &str) -> bool {
    lower_collation.ends_with("_bin")
        || lower_collation.ends_with("_cs")
        || lower_collation.ends_with("_cs_ks")
        || lower_collation.contains("_as_cs")
        || lower_collation.contains("_ai_cs")
}

fn compatible_preferred_ci_collation<'a>(
    charset: &str,
    preferred: Option<&'a str>,
    target: MysqlServerVersion,
) -> Option<&'a str> {
    let candidate = preferred?.trim();
    if candidate.is_empty() {
        return None;
    }
    let lower = candidate.to_ascii_lowercase();
    let expected_prefix = format!("{charset}_");
    if !lower.starts_with(&expected_prefix) || !lower.ends_with("_ci") || !is_collation_supported(candidate, target) {
        return None;
    }
    Some(candidate)
}

/// Adapt an unsupported MySQL/MariaDB collation name to a target-compatible equivalent.
/// Returns `Some(mapped)` only when `collation` is unsupported on `target`.
pub fn adapt_collation_name(
    collation: &str,
    target: MysqlServerVersion,
    preferred_target_collation: Option<&str>,
) -> Option<String> {
    let trimmed = collation.trim();
    if trimmed.is_empty() || is_collation_supported(trimmed, target) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let raw_charset = collation_charset_prefix(&lower);
    let effective_charset =
        if raw_charset == "utf8mb3" && !target.supports_utf8mb3_collation_names() { "utf8" } else { raw_charset };

    if lower == "utf8mb4_0900_bin" {
        return Some("utf8mb4_bin".to_string());
    }

    if lower.contains("_0900_")
        || lower.ends_with("_0900")
        || lower.contains("_uca1400_")
        || lower.ends_with("_uca1400")
    {
        if is_case_sensitive_or_bin_collation(&lower) {
            return Some(format!("{effective_charset}_bin"));
        }
        if let Some(preferred) =
            compatible_preferred_ci_collation(effective_charset, preferred_target_collation, target)
        {
            return Some(preferred.to_string());
        }
        return Some(format!("{effective_charset}_unicode_ci"));
    }

    if lower == "utf8mb3_tolower_ci" {
        if let Some(preferred) = compatible_preferred_ci_collation("utf8", preferred_target_collation, target) {
            return Some(preferred.to_string());
        }
        return Some("utf8_general_ci".to_string());
    }

    if let Some(rest) = lower.strip_prefix("utf8mb3_") {
        let mapped = format!("utf8_{rest}");
        if mapped.ends_with("_unicode_520_ci") && !target.supports_unicode_520_collations() {
            return Some("utf8_unicode_ci".to_string());
        }
        return Some(mapped);
    }

    if lower.ends_with("_unicode_520_ci") && !target.supports_unicode_520_collations() {
        return Some(format!("{effective_charset}_unicode_ci"));
    }

    None
}

pub fn adapt_column_data_type(
    data_type: &str,
    target: MysqlServerVersion,
    table: &str,
    column: &str,
    report: &mut VersionCompatReport,
) -> String {
    let trimmed = data_type.trim();
    if trimmed.eq_ignore_ascii_case("json") && !target.supports_json_type() {
        let label = target.display_label();
        report.push(
            table,
            column,
            trimmed,
            "longtext",
            "medium",
            format!(
                "-- Compatibility ({label}): mapped data type 'json' -> 'longtext' on column `{column}` (JSON requires MySQL 5.7.8+ / MariaDB 10.2.7+)."
            ),
            format!(
                "Target {label} does not support the JSON data type (requires MySQL 5.7.8+ / MariaDB 10.2.7+); mapped to 'longtext'."
            ),
        );
        return "longtext".to_string();
    }
    data_type.to_string()
}

/// If a MySQL expression default is simply a parenthesized timestamp keyword like
/// `(CURRENT_TIMESTAMP)` or `(CURRENT_TIMESTAMP(6))` or `(NOW())` on a TIMESTAMP/DATETIME
/// column, unwrap it to the bare 5.6/5.7-valid form.
fn unwrap_temporal_expression_default(expr_with_parens: &str, data_type: &str) -> Option<String> {
    let base_type = data_type.split('(').next().unwrap_or(data_type).trim();
    if !base_type.eq_ignore_ascii_case("timestamp") && !base_type.eq_ignore_ascii_case("datetime") {
        return None;
    }
    let mut inner = expr_with_parens.trim();
    while inner.starts_with('(') && inner.ends_with(')') && inner.len() >= 2 {
        let candidate = inner[1..inner.len() - 1].trim();
        // Ensure outer parens actually match each other rather than `(a) + (b)`.
        let mut depth = 0i32;
        let mut balanced = true;
        for ch in candidate.chars() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth < 0 {
                        balanced = false;
                        break;
                    }
                }
                _ => {}
            }
        }
        if balanced && depth == 0 {
            inner = candidate;
        } else {
            break;
        }
    }
    let keyword = if let Some((kw, prec)) = inner.split_once('(') {
        let prec = prec.strip_suffix(')')?.trim();
        if !prec.is_empty() && !prec.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        kw.trim()
    } else {
        inner
    };
    ["CURRENT_TIMESTAMP", "NOW", "LOCALTIME", "LOCALTIMESTAMP"]
        .iter()
        .any(|candidate| keyword.eq_ignore_ascii_case(candidate))
        .then(|| inner.to_string())
}

/// Adapt a rendered MySQL `DEFAULT <rendered>` expression for `target`.
/// Returns `Some(adapted_default)` to keep, or `None` when the expression default must be omitted.
pub fn adapt_rendered_column_default(
    rendered_default: &str,
    data_type: &str,
    is_nullable: bool,
    target: MysqlServerVersion,
    table: &str,
    column: &str,
    report: &mut VersionCompatReport,
) -> Option<String> {
    let trimmed = rendered_default.trim();
    if target.supports_expression_defaults() || !(trimmed.starts_with('(') && trimmed.ends_with(')')) {
        return Some(rendered_default.to_string());
    }

    if let Some(unwrapped) = unwrap_temporal_expression_default(trimmed, data_type) {
        let label = target.display_label();
        report.push(
            table,
            column,
            format!("DEFAULT {trimmed}"),
            format!("DEFAULT {unwrapped}"),
            "low",
            format!(
                "-- Compatibility ({label}): unwrapped expression default DEFAULT {trimmed} -> DEFAULT {unwrapped} on column `{column}`."
            ),
            format!(
                "Target {label} does not support parenthesized expression defaults; unwrapped DEFAULT {trimmed} to DEFAULT {unwrapped}."
            ),
        );
        return Some(unwrapped);
    }

    let label = target.display_label();
    let not_null_hint = if is_nullable {
        "Supply the value in the application or a BEFORE INSERT trigger."
    } else {
        "Column is NOT NULL; supply the value on INSERT or add a BEFORE INSERT trigger."
    };
    report.push(
        table,
        column,
        format!("DEFAULT {trimmed}"),
        "omitted",
        "high",
        format!(
            "-- Compatibility ({label}): omitted expression default DEFAULT {trimmed} on column `{column}` (requires MySQL 8.0.13+; {not_null_hint})"
        ),
        format!(
            "Target {label} does not support expression defaults (requires MySQL 8.0.13+); omitted DEFAULT {trimmed}. {not_null_hint}"
        ),
    );
    None
}

pub fn record_charset_or_collation_adaptation(
    kind: &str,
    from: &str,
    to: &str,
    target: MysqlServerVersion,
    table: &str,
    column: &str,
    report: &mut VersionCompatReport,
) {
    let label = target.display_label();
    let location = if column.is_empty() { String::new() } else { format!(" on column `{column}`") };
    report.push(
        table,
        column,
        from,
        to,
        "low",
        format!("-- Compatibility ({label}): mapped {kind} '{from}' -> '{to}'{location}."),
        format!("Target {label} does not support {kind} '{from}'; mapped to '{to}'."),
    );
}

/// Check if a standalone `CREATE INDEX` statement uses MySQL 8.0.13+ functional key parts.
pub fn is_mysql_functional_index_column(column: &str, is_expression: Option<bool>) -> bool {
    let trimmed = column.trim();
    // append_mysql_index_row wraps INFORMATION_SCHEMA.EXPRESSION in one pair
    // of parentheses. The key-list parentheses are not part of this value.
    is_expression.unwrap_or_else(|| trimmed.starts_with('(') && trimmed.ends_with(')'))
}

pub fn format_skipped_functional_index(
    table: &str,
    index_name: &str,
    original_sql: &str,
    target: MysqlServerVersion,
    report: &mut VersionCompatReport,
) -> String {
    let label = target.display_label();
    report.push(
        table,
        index_name,
        "FUNCTIONAL INDEX",
        "omitted",
        "high",
        format!(
            "-- Compatibility ({label}): skipped functional index `{index_name}` on `{table}` (functional key parts require MySQL 8.0.13+; use a generated column and index it instead)."
        ),
        format!(
            "Target {label} does not support functional index key parts (requires MySQL 8.0.13+); skipped index '{index_name}'. Use a generated column and index it instead."
        ),
    );
    format!("-- Skipped incompatible functional index `{index_name}`: {original_sql}")
}

struct LocationIndex {
    line_starts: Vec<usize>,
}

impl LocationIndex {
    fn new(sql: &str) -> Self {
        let mut line_starts = vec![0usize];
        for (idx, ch) in sql.char_indices() {
            if ch == '\n' {
                line_starts.push(idx + 1);
            }
        }
        Self { line_starts }
    }

    fn offset(&self, sql: &str, location: Location) -> usize {
        let line_idx = (location.line as usize).saturating_sub(1);
        let Some(&line_start) = self.line_starts.get(line_idx) else {
            return sql.len();
        };
        let target_col = (location.column as usize).saturating_sub(1);
        let slice = &sql[line_start..];
        for (col, (rel, ch)) in slice.char_indices().enumerate() {
            if col == target_col || ch == '\n' {
                return line_start + rel;
            }
        }
        sql.len()
    }
}

#[derive(Debug, Clone)]
struct TextEdit {
    start: usize,
    end: usize,
    replacement: String,
    /// Element-level removals supersede edits nested inside their span.
    is_outer_removal: bool,
}

fn apply_edits(sql: &str, mut edits: Vec<TextEdit>) -> String {
    if edits.is_empty() {
        return sql.to_string();
    }
    let outer_spans: Vec<(usize, usize)> =
        edits.iter().filter(|e| e.is_outer_removal).map(|e| (e.start, e.end)).collect();
    edits.retain(|e| e.is_outer_removal || !outer_spans.iter().any(|&(s, en)| e.start >= s && e.end <= en));
    edits.sort_by(|a, b| a.start.cmp(&b.start).then_with(|| b.end.cmp(&a.end)));

    // Deduplicate / guard against any accidental overlap.
    let mut clean: Vec<TextEdit> = Vec::with_capacity(edits.len());
    for edit in edits {
        if clean.last().is_some_and(|prev| edit.start < prev.end) {
            continue;
        }
        clean.push(edit);
    }

    let mut out = sql.to_string();
    for edit in clean.into_iter().rev() {
        out.replace_range(edit.start..edit.end, &edit.replacement);
    }
    out
}

fn expand_preceding_space(sql: &str, start: usize) -> usize {
    if start > 0 && sql.as_bytes()[start - 1] == b' ' {
        start - 1
    } else {
        start
    }
}

fn word_eq(token: &TokenWithSpan, expected: &str) -> bool {
    matches!(&token.token, Token::Word(w) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case(expected))
}

fn format_identifier_like_token(token: &Token, new_value: &str) -> Option<String> {
    match token {
        Token::Word(w) => match w.quote_style {
            Some(q) => Some(format!("{q}{new_value}{q}")),
            None => Some(new_value.to_string()),
        },
        Token::SingleQuotedString(_) => Some(format!("'{new_value}'")),
        _ => None,
    }
}

fn token_identifier_value(token: &Token) -> Option<&str> {
    match token {
        Token::Word(w) => Some(w.value.as_str()),
        Token::SingleQuotedString(s) => Some(s.as_str()),
        _ => None,
    }
}

fn parse_mysql_versioned_comment(comment_body: &str) -> Option<(u32, &str)> {
    let rest = comment_body.strip_prefix('!')?;
    // MariaDB-specific comments `/*!M100201 ... */` are not plain MySQL comments.
    if rest.starts_with(['M', 'm']) {
        return None;
    }
    let digit_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if !(5..=6).contains(&digit_len) {
        return None;
    }
    let version_num = rest[..digit_len].parse::<u32>().ok()?;
    let inner = rest[digit_len..].trim();
    Some((version_num, inner))
}

fn extract_element_name_on_line(sql: &str, comment_start: usize) -> String {
    let line_start = sql[..comment_start].rfind('\n').map_or(0, |pos| pos + 1);
    let prefix = sql[line_start..comment_start].trim();
    if prefix.is_empty() || prefix.starts_with(')') {
        return String::new();
    }
    let Ok(tokens) = Tokenizer::new(&MySqlDialect {}, prefix).tokenize() else {
        return String::new();
    };
    let words: Vec<&Token> = tokens.iter().filter(|t| !matches!(t, Token::Whitespace(_))).collect();
    let Some(first) = words.first() else {
        return String::new();
    };
    let is_kw = |t: &&Token, expected: &str| matches!(t, Token::Word(w) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case(expected));
    if is_kw(first, "CONSTRAINT") {
        return words.get(1).and_then(|t| token_identifier_value(t)).unwrap_or("").to_string();
    }
    if is_kw(first, "KEY")
        || is_kw(first, "INDEX")
        || is_kw(first, "UNIQUE")
        || is_kw(first, "FULLTEXT")
        || is_kw(first, "SPATIAL")
    {
        let mut i = 0usize;
        if is_kw(first, "UNIQUE") || is_kw(first, "FULLTEXT") || is_kw(first, "SPATIAL") {
            i += 1;
        }
        if words.get(i).is_some_and(|t| is_kw(t, "KEY") || is_kw(t, "INDEX")) {
            i += 1;
        }
        if let Some(tok) = words.get(i).filter(|t| !matches!(t, Token::LParen) && !is_kw(t, "USING")) {
            return token_identifier_value(tok).unwrap_or("").to_string();
        }
        return String::new();
    }
    token_identifier_value(first).unwrap_or("").to_string()
}

/// Scan `sql` outside string literals, quoted identifiers, and ordinary comments:
/// 1. Remove MySQL `/*!NNNNN ... */` conditional comments that `target` does not execute,
///    recording structured warnings and SQL comments.
/// 2. Return a shadow string `scan_sql` of identical byte length and line/column geometry
///    where any remaining kept `/*!NNNNN ... */` comments are blanked with spaces so
///    `sqlparser`'s MySQL conditional-comment location quirk cannot shift subsequent spans.
fn preprocess_mysql_versioned_comments(
    sql: &str,
    table: &str,
    target: MysqlServerVersion,
    report: &mut VersionCompatReport,
) -> (String, String) {
    let bytes = sql.as_bytes();
    let mut edits: Vec<TextEdit> = Vec::new();
    let mut kept_spans: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        match bytes[i] {
            b'\'' => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'\'' {
                        i += 1;
                        if i < bytes.len() && bytes[i] == b'\'' {
                            i += 1;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
            }
            b'"' => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        i += 1;
                        if i < bytes.len() && bytes[i] == b'"' {
                            i += 1;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
            }
            b'`' => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'`' {
                        i += 1;
                        if i < bytes.len() && bytes[i] == b'`' {
                            i += 1;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
            }
            b'-' if bytes.get(i + 1) == Some(&b'-') && bytes.get(i + 2).is_none_or(|b| b.is_ascii_whitespace()) => {
                i = sql[i..].find('\n').map_or(bytes.len(), |rel| i + rel + 1);
            }
            b'#' => {
                i = sql[i..].find('\n').map_or(bytes.len(), |rel| i + rel + 1);
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                let comment_start = i;
                let Some(rel_end) = sql[i + 2..].find("*/") else {
                    break;
                };
                let body = &sql[i + 2..i + 2 + rel_end];
                let comment_end = i + 2 + rel_end + 2;
                if let Some((version_num, inner)) = parse_mysql_versioned_comment(body) {
                    if !target.executes_mysql_versioned_comment(version_num) {
                        let start = expand_preceding_space(sql, comment_start);
                        edits.push(TextEdit {
                            start,
                            end: comment_end,
                            replacement: String::new(),
                            is_outer_removal: false,
                        });
                        let elem_name = extract_element_name_on_line(sql, comment_start);
                        record_versioned_comment_warning(target, table, &elem_name, version_num, inner, report);
                    } else {
                        kept_spans.push((comment_start, comment_end));
                    }
                }
                i = comment_end;
            }
            _ => i += 1,
        }
    }

    let cleaned = apply_edits(sql, edits);
    if kept_spans.is_empty() {
        return (cleaned.clone(), cleaned);
    }
    let scan_sql = unmask_versioned_comment_delimiters_for_scan(&cleaned);
    (cleaned, scan_sql)
}

/// Replace only the `/*!NNNNN` prefix and matching `*/` suffix of MySQL conditional
/// comments with equal-length ASCII spaces in a scratch copy passed to `sqlparser`.
/// This preserves exact byte/line/column geometry for every token (before, inside, and
/// after the comment) while avoiding `sqlparser`'s conditional-comment span shift.
fn unmask_versioned_comment_delimiters_for_scan(sql: &str) -> String {
    let mut scan_bytes = sql.as_bytes().to_vec();
    let cbytes = sql.as_bytes();
    let mut j = 0usize;
    while j < cbytes.len() {
        match cbytes[j] {
            b'\'' | b'"' | b'`' => {
                let q = cbytes[j];
                j += 1;
                while j < cbytes.len() {
                    if q != b'`' && cbytes[j] == b'\\' && j + 1 < cbytes.len() {
                        j += 2;
                        continue;
                    }
                    if cbytes[j] == q {
                        j += 1;
                        if j < cbytes.len() && cbytes[j] == q {
                            j += 1;
                            continue;
                        }
                        break;
                    }
                    j += 1;
                }
            }
            b'-' if cbytes.get(j + 1) == Some(&b'-') && cbytes.get(j + 2).is_none_or(|b| b.is_ascii_whitespace()) => {
                j = sql[j..].find('\n').map_or(cbytes.len(), |rel| j + rel + 1);
            }
            b'#' => {
                j = sql[j..].find('\n').map_or(cbytes.len(), |rel| j + rel + 1);
            }
            b'/' if cbytes.get(j + 1) == Some(&b'*') && cbytes.get(j + 2) == Some(&b'!') => {
                if let Some(rel_end) = sql[j + 2..].find("*/") {
                    let body_start = j + 3;
                    let digit_len = cbytes[body_start..].iter().take_while(|b| b.is_ascii_digit()).count();
                    let prefix_end = body_start + digit_len;
                    let close_start = j + 2 + rel_end;
                    let end = close_start + 2;
                    for b in &mut scan_bytes[j..prefix_end] {
                        *b = b' ';
                    }
                    for b in &mut scan_bytes[close_start..end] {
                        *b = b' ';
                    }
                    j = end;
                } else {
                    break;
                }
            }
            _ => j += 1,
        }
    }
    String::from_utf8(scan_bytes).unwrap_or_else(|_| sql.to_string())
}

fn record_versioned_comment_warning(
    target: MysqlServerVersion,
    table: &str,
    current_element_name: &str,
    version_num: u32,
    inner: &str,
    report: &mut VersionCompatReport,
) {
    let upper = inner.to_ascii_uppercase();
    let label = target.display_label();
    if upper == "ENCRYPTION='N'" || upper == "ENCRYPTION = 'N'" {
        // Encryption is already disabled; strip silently without noisy warnings.
        return;
    }
    if upper.contains("INVISIBLE") {
        let scope =
            if current_element_name.is_empty() { "index/column".to_string() } else { current_element_name.to_string() };
        report.push(
            table,
            current_element_name,
            "INVISIBLE",
            "removed",
            "medium",
            format!("-- Compatibility ({label}): removed unsupported INVISIBLE modifier on `{scope}`."),
            format!("Target {label} does not support INVISIBLE on '{scope}'; removed the modifier."),
        );
    } else if upper.starts_with("SRID") {
        report.push(
            table,
            current_element_name,
            inner,
            "removed",
            "medium",
            format!(
                "-- Compatibility ({label}): removed unsupported spatial '{inner}' modifier (requires MySQL 8.0.3+)."
            ),
            format!(
                "Target {label} does not support spatial '{inner}' column attributes (requires MySQL 8.0.3+); removed."
            ),
        );
    } else if upper.contains("NOT ENFORCED") {
        report.push(
            table,
            current_element_name,
            "NOT ENFORCED",
            "removed",
            "medium",
            format!(
                "-- Compatibility ({label}): removed unsupported 'NOT ENFORCED' clause (requires MySQL 8.0.16+)."
            ),
            format!(
                "Target {label} does not support CHECK constraint 'NOT ENFORCED' syntax (requires MySQL 8.0.16+); removed."
            ),
        );
    } else if upper.contains("ENCRYPTION") {
        report.push(
            table,
            "",
            inner,
            "removed",
            "medium",
            format!("-- Compatibility ({label}): removed unsupported table option '{inner}'."),
            format!("Target {label} does not support table option '{inner}'; removed."),
        );
    } else if !inner.is_empty() {
        report.push(
            table,
            current_element_name,
            inner,
            "removed",
            "low",
            format!(
                "-- Compatibility ({label}): removed unsupported MySQL versioned clause '/*!{version_num} {inner} */'."
            ),
            format!("Target {label} does not support MySQL versioned clause '{inner}'; removed."),
        );
    }
}

struct DdlAdaptContext<'a> {
    sql: &'a str,
    loc: &'a LocationIndex,
    target: MysqlServerVersion,
    preferred_target_collation: Option<&'a str>,
    table: &'a str,
}

fn try_adapt_collation_at(
    ctx: &DdlAdaptContext<'_>,
    tokens: &[&TokenWithSpan],
    idx: usize,
    column: &str,
    edits: &mut Vec<TextEdit>,
    report: &mut VersionCompatReport,
) -> Option<usize> {
    if !word_eq(tokens[idx], "COLLATE") {
        return None;
    }
    let mut val_idx = idx + 1;
    if tokens.get(val_idx).is_some_and(|t| matches!(t.token, Token::Eq)) {
        val_idx += 1;
    }
    let val_tok = tokens.get(val_idx)?;
    if let Some((raw_val, mapped, formatted)) = token_identifier_value(&val_tok.token).and_then(|raw_val| {
        let mapped = adapt_collation_name(raw_val, ctx.target, ctx.preferred_target_collation)?;
        let formatted = format_identifier_like_token(&val_tok.token, &mapped)?;
        Some((raw_val, mapped, formatted))
    }) {
        record_charset_or_collation_adaptation("collation", raw_val, &mapped, ctx.target, ctx.table, column, report);
        edits.push(TextEdit {
            start: ctx.loc.offset(ctx.sql, val_tok.span.start),
            end: ctx.loc.offset(ctx.sql, val_tok.span.end),
            replacement: formatted,
            is_outer_removal: false,
        });
    }
    Some(val_idx + 1)
}

fn try_adapt_charset_at(
    ctx: &DdlAdaptContext<'_>,
    tokens: &[&TokenWithSpan],
    idx: usize,
    column: &str,
    edits: &mut Vec<TextEdit>,
    report: &mut VersionCompatReport,
) -> Option<usize> {
    let tok = tokens[idx];
    let is_character_set = word_eq(tok, "CHARACTER") && tokens.get(idx + 1).is_some_and(|t| word_eq(t, "SET"));
    if !word_eq(tok, "CHARSET") && !is_character_set {
        return None;
    }
    let mut val_idx = idx + if is_character_set { 2 } else { 1 };
    if tokens.get(val_idx).is_some_and(|t| matches!(t.token, Token::Eq)) {
        val_idx += 1;
    }
    let val_tok = tokens.get(val_idx)?;
    if let Some((raw_val, mapped, formatted)) = token_identifier_value(&val_tok.token).and_then(|raw_val| {
        let mapped = adapt_charset_name(raw_val, ctx.target)?;
        let formatted = format_identifier_like_token(&val_tok.token, &mapped)?;
        Some((raw_val, mapped, formatted))
    }) {
        record_charset_or_collation_adaptation("charset", raw_val, &mapped, ctx.target, ctx.table, column, report);
        edits.push(TextEdit {
            start: ctx.loc.offset(ctx.sql, val_tok.span.start),
            end: ctx.loc.offset(ctx.sql, val_tok.span.end),
            replacement: formatted,
            is_outer_removal: false,
        });
    }
    Some(val_idx + 1)
}

struct TableElement {
    start_tok: usize,
    end_tok: usize, // exclusive
    trailing_comma_tok: Option<usize>,
    removed: bool,
}

/// Adapt a native MySQL `CREATE TABLE` DDL statement to `target` without touching string
/// literals, ordinary comments, or quoted identifiers.
pub fn adapt_mysql_create_table_ddl(
    sql: &str,
    table: &str,
    target: MysqlServerVersion,
    preferred_target_collation: Option<&str>,
) -> (String, VersionCompatReport) {
    let mut report = VersionCompatReport::default();
    let (cleaned_sql, scan_sql) = preprocess_mysql_versioned_comments(sql, table, target, &mut report);
    let sql = cleaned_sql.as_str();
    let Ok(raw_tokens) = Tokenizer::new(&MySqlDialect {}, &scan_sql).tokenize_with_location() else {
        return (cleaned_sql, report);
    };
    let loc = LocationIndex::new(sql);
    let code_tokens: Vec<&TokenWithSpan> =
        raw_tokens.iter().filter(|t| !matches!(t.token, Token::Whitespace(_))).collect();

    if !code_tokens.first().is_some_and(|t| word_eq(t, "CREATE")) {
        let (adapted, extra_report) = adapt_mysql_general_ddl(sql, table, target, preferred_target_collation);
        report.extend_from(extra_report);
        return (adapted, report);
    }
    let Some(table_idx) = code_tokens.iter().take(4).position(|t| word_eq(t, "TABLE")) else {
        let (adapted, extra_report) = adapt_mysql_general_ddl(sql, table, target, preferred_target_collation);
        report.extend_from(extra_report);
        return (adapted, report);
    };
    let Some(open_paren) = code_tokens
        .iter()
        .enumerate()
        .skip(table_idx + 1)
        .find_map(|(i, t)| matches!(t.token, Token::LParen).then_some(i))
    else {
        let (adapted, extra_report) = adapt_mysql_general_ddl(sql, table, target, preferred_target_collation);
        report.extend_from(extra_report);
        return (adapted, report);
    };

    // Locate the matching closing `)` of the CREATE TABLE body and split depth-1 elements.
    let mut depth = 1i32;
    let mut close_paren = None;
    let mut elements: Vec<TableElement> = Vec::new();
    let mut elem_start = open_paren + 1;
    let mut i = open_paren + 1;
    while i < code_tokens.len() {
        match code_tokens[i].token {
            Token::LParen => depth += 1,
            Token::RParen => {
                depth -= 1;
                if depth == 0 {
                    if elem_start < i {
                        elements.push(TableElement {
                            start_tok: elem_start,
                            end_tok: i,
                            trailing_comma_tok: None,
                            removed: false,
                        });
                    }
                    close_paren = Some(i);
                    break;
                }
            }
            Token::Comma if depth == 1 => {
                elements.push(TableElement {
                    start_tok: elem_start,
                    end_tok: i,
                    trailing_comma_tok: Some(i),
                    removed: false,
                });
                elem_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let Some(close_paren) = close_paren else {
        return (sql.to_string(), report);
    };

    let ctx = DdlAdaptContext { sql, loc: &loc, target, preferred_target_collation, table };
    let mut edits: Vec<TextEdit> = Vec::new();

    // Process each depth-1 element inside `CREATE TABLE (...)`.
    for elem in &mut elements {
        let slice = &code_tokens[elem.start_tok..elem.end_tok];
        if slice.is_empty() {
            continue;
        }
        let first = slice[0];
        let is_constraint_or_index =
            ["CONSTRAINT", "PRIMARY", "UNIQUE", "KEY", "INDEX", "FOREIGN", "CHECK", "FULLTEXT", "SPATIAL"]
                .iter()
                .any(|kw| word_eq(first, kw));

        if !is_constraint_or_index {
            // Column definition.
            let col_name = token_identifier_value(&first.token).unwrap_or("").to_string();
            let col_type = slice.get(1).and_then(|t| token_identifier_value(&t.token)).unwrap_or("");

            // JSON -> LONGTEXT on MySQL < 5.7.8 / MariaDB < 10.2.7
            if let Some(type_tok) = slice.get(1).filter(|t| word_eq(t, "JSON") && !target.supports_json_type()) {
                let _ = adapt_column_data_type("json", target, table, &col_name, &mut report);
                edits.push(TextEdit {
                    start: loc.offset(sql, type_tok.span.start),
                    end: loc.offset(sql, type_tok.span.end),
                    replacement: "longtext".to_string(),
                    is_outer_removal: false,
                });
            }

            let mut idx = 1usize;
            let mut sub_depth = 0i32;
            while idx < slice.len() {
                let tok = slice[idx];
                match tok.token {
                    Token::LParen => {
                        sub_depth += 1;
                        idx += 1;
                        continue;
                    }
                    Token::RParen => {
                        sub_depth -= 1;
                        idx += 1;
                        continue;
                    }
                    _ => {}
                }

                // COLLATE anywhere in column declaration or generated expression.
                if let Some(next_idx) = try_adapt_collation_at(&ctx, slice, idx, &col_name, &mut edits, &mut report) {
                    idx = next_idx;
                    continue;
                }

                // CHARACTER SET / CHARSET at column level (sub_depth == 0)
                if sub_depth == 0 {
                    if let Some(next_idx) = try_adapt_charset_at(&ctx, slice, idx, &col_name, &mut edits, &mut report) {
                        idx = next_idx;
                        continue;
                    }
                }

                // DEFAULT (expr) at column level
                if sub_depth == 0
                    && word_eq(tok, "DEFAULT")
                    && slice.get(idx + 1).is_some_and(|t| matches!(t.token, Token::LParen))
                {
                    let mut paren_depth = 0i32;
                    let mut end_idx = idx + 1;
                    while end_idx < slice.len() {
                        match slice[end_idx].token {
                            Token::LParen => paren_depth += 1,
                            Token::RParen => {
                                paren_depth -= 1;
                                if paren_depth == 0 {
                                    break;
                                }
                            }
                            _ => {}
                        }
                        end_idx += 1;
                    }
                    if paren_depth == 0 && end_idx < slice.len() && !target.supports_expression_defaults() {
                        let expr_start = loc.offset(sql, slice[idx + 1].span.start);
                        let expr_end = loc.offset(sql, slice[end_idx].span.end);
                        let expr_text = &sql[expr_start..expr_end];
                        let is_not_null = slice.windows(2).any(|w| word_eq(w[0], "NOT") && word_eq(w[1], "NULL"));
                        match adapt_rendered_column_default(
                            expr_text,
                            col_type,
                            !is_not_null,
                            target,
                            table,
                            &col_name,
                            &mut report,
                        ) {
                            Some(replacement_expr) => {
                                edits.push(TextEdit {
                                    start: expr_start,
                                    end: expr_end,
                                    replacement: replacement_expr,
                                    is_outer_removal: false,
                                });
                            }
                            None => {
                                let clause_start = expand_preceding_space(sql, loc.offset(sql, tok.span.start));
                                edits.push(TextEdit {
                                    start: clause_start,
                                    end: expr_end,
                                    replacement: String::new(),
                                    is_outer_removal: false,
                                });
                            }
                        }
                        idx = end_idx + 1;
                        continue;
                    }
                }

                // Bare INVISIBLE / VISIBLE on column
                if sub_depth == 0 && word_eq(tok, "INVISIBLE") && !target.supports_invisible_columns() {
                    let label = target.display_label();
                    report.push(
                        table,
                        &col_name,
                        "INVISIBLE",
                        "removed",
                        "medium",
                        format!(
                            "-- Compatibility ({label}): removed unsupported INVISIBLE modifier on column `{col_name}` (requires MySQL 8.0.23+ / MariaDB 10.3.3+)."
                        ),
                        format!(
                            "Target {label} does not support INVISIBLE columns (requires MySQL 8.0.23+ / MariaDB 10.3.3+); removed modifier."
                        ),
                    );
                    edits.push(TextEdit {
                        start: expand_preceding_space(sql, loc.offset(sql, tok.span.start)),
                        end: loc.offset(sql, tok.span.end),
                        replacement: String::new(),
                        is_outer_removal: false,
                    });
                    idx += 1;
                    continue;
                }
                if sub_depth == 0 && word_eq(tok, "VISIBLE") && !target.supports_column_visible_keyword() {
                    edits.push(TextEdit {
                        start: expand_preceding_space(sql, loc.offset(sql, tok.span.start)),
                        end: loc.offset(sql, tok.span.end),
                        replacement: String::new(),
                        is_outer_removal: false,
                    });
                    idx += 1;
                    continue;
                }

                // Bare SRID <n> on column
                if sub_depth == 0 && word_eq(tok, "SRID") && !target.supports_srid_attribute() {
                    if let Some(num_tok) = slice.get(idx + 1).filter(|t| matches!(t.token, Token::Number(_, _))) {
                        let srid_start = loc.offset(sql, tok.span.start);
                        let srid_end = loc.offset(sql, num_tok.span.end);
                        let srid_text = &sql[srid_start..srid_end];
                        let label = target.display_label();
                        report.push(
                            table,
                            &col_name,
                            srid_text,
                            "removed",
                            "medium",
                            format!(
                                "-- Compatibility ({label}): removed unsupported spatial '{srid_text}' on column `{col_name}` (requires MySQL 8.0.3+)."
                            ),
                            format!(
                                "Target {label} does not support spatial '{srid_text}' column attributes (requires MySQL 8.0.3+); removed."
                            ),
                        );
                        edits.push(TextEdit {
                            start: expand_preceding_space(sql, srid_start),
                            end: srid_end,
                            replacement: String::new(),
                            is_outer_removal: false,
                        });
                        idx += 2;
                        continue;
                    }
                }

                // GENERATED ALWAYS AS (...) warning on MySQL < 5.7.6 / MariaDB < 10.2.1
                if sub_depth == 0
                    && word_eq(tok, "GENERATED")
                    && slice.get(idx + 1).is_some_and(|t| word_eq(t, "ALWAYS"))
                    && !target.supports_generated_columns()
                {
                    let label = target.display_label();
                    report.push(
                        table,
                        &col_name,
                        "GENERATED ALWAYS AS",
                        "manual review",
                        "high",
                        format!(
                            "-- Compatibility ({label}): column `{col_name}` uses GENERATED ALWAYS AS (...) which requires MySQL 5.7.6+ / MariaDB 10.2.1+; manual adjustment required."
                        ),
                        format!(
                            "Target {label} does not support GENERATED ALWAYS AS (...) columns (requires MySQL 5.7.6+ / MariaDB 10.2.1+); manual adjustment required."
                        ),
                    );
                }

                // Inline column CHECK (...) [NOT] ENFORCED
                if sub_depth == 0 && word_eq(tok, "CHECK") {
                    handle_check_clause(&ctx, slice, idx, &col_name, &mut edits, &mut report);
                }

                idx += 1;
            }
        } else {
            // Table-level index or constraint.
            let is_secondary_index = word_eq(first, "KEY")
                || word_eq(first, "INDEX")
                || word_eq(first, "FULLTEXT")
                || word_eq(first, "SPATIAL")
                || (word_eq(first, "UNIQUE") && slice.get(1).is_none_or(|t| !word_eq(t, "CONSTRAINT")));

            let elem_name = extract_table_element_name(slice);

            if is_secondary_index {
                // Check for functional key part `((expr))` inside the key-part list `(...)`.
                if !target.supports_functional_indexes() && index_element_has_functional_key_part(slice) {
                    elem.removed = true;
                    let label = target.display_label();
                    let display_idx = if elem_name.is_empty() { "<unnamed>" } else { elem_name.as_str() };
                    report.push(
                        table,
                        &elem_name,
                        "FUNCTIONAL INDEX",
                        "omitted",
                        "high",
                        format!(
                            "-- Compatibility ({label}): skipped functional index `{display_idx}` on `{table}` (functional key parts require MySQL 8.0.13+; use a generated column and index it instead)."
                        ),
                        format!(
                            "Target {label} does not support functional index key parts (requires MySQL 8.0.13+); skipped index '{display_idx}'. Use a generated column and index it instead."
                        ),
                    );
                    continue;
                }

                // Strip bare INVISIBLE / VISIBLE on secondary index when unsupported.
                if !target.supports_index_visibility() {
                    let mut sub_depth = 0i32;
                    for tok in slice {
                        match tok.token {
                            Token::LParen => sub_depth += 1,
                            Token::RParen => sub_depth -= 1,
                            _ if sub_depth == 0 && word_eq(tok, "INVISIBLE") => {
                                let label = target.display_label();
                                let display_idx = if elem_name.is_empty() { "index" } else { elem_name.as_str() };
                                report.push(
                                    table,
                                    &elem_name,
                                    "INVISIBLE",
                                    "removed",
                                    "medium",
                                    format!(
                                        "-- Compatibility ({label}): removed unsupported INVISIBLE modifier on index `{display_idx}` (requires MySQL 8.0.0+)."
                                    ),
                                    format!(
                                        "Target {label} does not support INVISIBLE indexes (requires MySQL 8.0.0+); removed modifier on '{display_idx}'."
                                    ),
                                );
                                edits.push(TextEdit {
                                    start: expand_preceding_space(sql, loc.offset(sql, tok.span.start)),
                                    end: loc.offset(sql, tok.span.end),
                                    replacement: String::new(),
                                    is_outer_removal: false,
                                });
                            }
                            _ if sub_depth == 0 && word_eq(tok, "VISIBLE") => {
                                edits.push(TextEdit {
                                    start: expand_preceding_space(sql, loc.offset(sql, tok.span.start)),
                                    end: loc.offset(sql, tok.span.end),
                                    replacement: String::new(),
                                    is_outer_removal: false,
                                });
                            }
                            _ => {}
                        }
                    }
                }
            }

            // Table-level CHECK (...) and any COLLATE inside constraints/check expressions.
            let mut idx = 0usize;
            let mut sub_depth = 0i32;
            while idx < slice.len() {
                let tok = slice[idx];
                match tok.token {
                    Token::LParen => sub_depth += 1,
                    Token::RParen => sub_depth -= 1,
                    _ => {}
                }
                if sub_depth == 0 && word_eq(tok, "CHECK") {
                    handle_check_clause(&ctx, slice, idx, &elem_name, &mut edits, &mut report);
                } else if let Some(next_idx) =
                    try_adapt_collation_at(&ctx, slice, idx, &elem_name, &mut edits, &mut report)
                {
                    idx = next_idx;
                    continue;
                }
                idx += 1;
            }
        }
    }

    // Build outer removal edits for removed elements (e.g. functional indexes) with clean comma handling.
    let mut k = 0usize;
    while k < elements.len() {
        if !elements[k].removed {
            k += 1;
            continue;
        }
        let has_kept_after = elements[k + 1..].iter().any(|e| !e.removed);
        if has_kept_after {
            let elem_start_off = line_indent_start(sql, loc.offset(sql, code_tokens[elements[k].start_tok].span.start));
            let comma_end = elements[k]
                .trailing_comma_tok
                .map(|ci| loc.offset(sql, code_tokens[ci].span.end))
                .unwrap_or_else(|| loc.offset(sql, code_tokens[elements[k].end_tok - 1].span.end));
            let remove_end = consume_trailing_newline(sql, comma_end);
            edits.push(TextEdit {
                start: elem_start_off,
                end: remove_end,
                replacement: String::new(),
                is_outer_removal: true,
            });
            k += 1;
        } else {
            // Trailing run of removed elements: delete from the previous kept element's comma through the end of the last removed element.
            let run_end = elements.len() - 1;
            let start_off = if k > 0 {
                elements[k - 1]
                    .trailing_comma_tok
                    .map(|ci| loc.offset(sql, code_tokens[ci].span.start))
                    .unwrap_or_else(|| loc.offset(sql, code_tokens[elements[k].start_tok].span.start))
            } else {
                loc.offset(sql, code_tokens[elements[k].start_tok].span.start)
            };
            let end_off = loc.offset(sql, code_tokens[elements[run_end].end_tok - 1].span.end);
            edits.push(TextEdit { start: start_off, end: end_off, replacement: String::new(), is_outer_removal: true });
            break;
        }
    }

    // Process table options after `close_paren` (depth == 0).
    let mut i = close_paren + 1;
    while i < code_tokens.len() {
        let tok = code_tokens[i];
        if matches!(tok.token, Token::SemiColon) {
            break;
        }
        if word_eq(tok, "PARTITION") {
            // Still scan remaining tokens for unsupported COLLATE inside partition definitions.
            i += 1;
            continue;
        }
        if let Some(next_idx) = try_adapt_collation_at(&ctx, &code_tokens, i, "", &mut edits, &mut report) {
            i = next_idx;
            continue;
        }
        if let Some(next_idx) = try_adapt_charset_at(&ctx, &code_tokens, i, "", &mut edits, &mut report) {
            i = next_idx;
            continue;
        }
        if word_eq(tok, "ENCRYPTION") && !target.supports_table_encryption_option() {
            let mut val_idx = i + 1;
            if code_tokens.get(val_idx).is_some_and(|t| matches!(t.token, Token::Eq)) {
                val_idx += 1;
            }
            if let Some(val_tok) = code_tokens.get(val_idx) {
                let raw_val = token_identifier_value(&val_tok.token).unwrap_or("");
                if !raw_val.eq_ignore_ascii_case("N") {
                    let label = target.display_label();
                    report.push(
                        table,
                        "",
                        format!("ENCRYPTION='{raw_val}'"),
                        "removed",
                        "medium",
                        format!("-- Compatibility ({label}): removed unsupported table option ENCRYPTION='{raw_val}'."),
                        format!("Target {label} does not support table option ENCRYPTION='{raw_val}'; removed."),
                    );
                }
                edits.push(TextEdit {
                    start: expand_preceding_space(sql, loc.offset(sql, tok.span.start)),
                    end: loc.offset(sql, val_tok.span.end),
                    replacement: String::new(),
                    is_outer_removal: false,
                });
                i = val_idx + 1;
                continue;
            }
        }
        if (word_eq(tok, "SECONDARY_ENGINE") && !target.supports_secondary_engine_option())
            || ((word_eq(tok, "ENGINE_ATTRIBUTE") || word_eq(tok, "SECONDARY_ENGINE_ATTRIBUTE"))
                && !target.supports_engine_attribute_option())
        {
            let mut val_idx = i + 1;
            if code_tokens.get(val_idx).is_some_and(|t| matches!(t.token, Token::Eq)) {
                val_idx += 1;
            }
            if let Some(val_tok) = code_tokens.get(val_idx) {
                let clause_start = loc.offset(sql, tok.span.start);
                let clause_end = loc.offset(sql, val_tok.span.end);
                let clause_text = &sql[clause_start..clause_end];
                let label = target.display_label();
                report.push(
                    table,
                    "",
                    clause_text,
                    "removed",
                    "low",
                    format!("-- Compatibility ({label}): removed unsupported table option '{clause_text}'."),
                    format!("Target {label} does not support table option '{clause_text}'; removed."),
                );
                edits.push(TextEdit {
                    start: expand_preceding_space(sql, clause_start),
                    end: clause_end,
                    replacement: String::new(),
                    is_outer_removal: false,
                });
                i = val_idx + 1;
                continue;
            }
        }
        i += 1;
    }

    (apply_edits(sql, edits), report)
}

fn handle_check_clause(
    ctx: &DdlAdaptContext<'_>,
    slice: &[&TokenWithSpan],
    check_idx: usize,
    elem_name: &str,
    edits: &mut Vec<TextEdit>,
    report: &mut VersionCompatReport,
) {
    let Some(lparen_idx) =
        (check_idx + 1 < slice.len() && matches!(slice[check_idx + 1].token, Token::LParen)).then_some(check_idx + 1)
    else {
        return;
    };
    let mut depth = 0i32;
    let mut rparen_idx = lparen_idx;
    while rparen_idx < slice.len() {
        match slice[rparen_idx].token {
            Token::LParen => depth += 1,
            Token::RParen => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ => {}
        }
        rparen_idx += 1;
    }
    if depth != 0 || rparen_idx >= slice.len() {
        return;
    }

    let label = ctx.target.display_label();
    if !ctx.target.supports_check_enforced_clause() {
        let after = rparen_idx + 1;
        if slice.get(after).is_some_and(|t| word_eq(t, "NOT"))
            && slice.get(after + 1).is_some_and(|t| word_eq(t, "ENFORCED"))
        {
            report.push(
                ctx.table,
                elem_name,
                "NOT ENFORCED",
                "removed",
                "medium",
                format!(
                    "-- Compatibility ({label}): removed unsupported 'NOT ENFORCED' on CHECK constraint (requires MySQL 8.0.16+)."
                ),
                format!(
                    "Target {label} does not support CHECK constraint 'NOT ENFORCED' syntax (requires MySQL 8.0.16+); removed."
                ),
            );
            edits.push(TextEdit {
                start: expand_preceding_space(ctx.sql, ctx.loc.offset(ctx.sql, slice[after].span.start)),
                end: ctx.loc.offset(ctx.sql, slice[after + 1].span.end),
                replacement: String::new(),
                is_outer_removal: false,
            });
        } else if slice.get(after).is_some_and(|t| word_eq(t, "ENFORCED")) {
            edits.push(TextEdit {
                start: expand_preceding_space(ctx.sql, ctx.loc.offset(ctx.sql, slice[after].span.start)),
                end: ctx.loc.offset(ctx.sql, slice[after].span.end),
                replacement: String::new(),
                is_outer_removal: false,
            });
        }
    }

    if !ctx.target.enforces_check_constraints() {
        let scope = if elem_name.is_empty() { String::new() } else { format!(" `{elem_name}`") };
        report.push(
            ctx.table,
            elem_name,
            "CHECK",
            "parsed only",
            "medium",
            format!(
                "-- Compatibility ({label}): CHECK constraint{scope} is parsed but NOT enforced on {label} (enforced starting in MySQL 8.0.16)."
            ),
            format!(
                "Target {label} parses CHECK constraints without enforcing them (enforced starting in MySQL 8.0.16)."
            ),
        );
    }
}

fn extract_table_element_name(slice: &[&TokenWithSpan]) -> String {
    if slice.is_empty() {
        return String::new();
    }
    if word_eq(slice[0], "CONSTRAINT") {
        return slice.get(1).and_then(|t| token_identifier_value(&t.token)).unwrap_or("").to_string();
    }
    let mut i = 0usize;
    if word_eq(slice[0], "UNIQUE") || word_eq(slice[0], "FULLTEXT") || word_eq(slice[0], "SPATIAL") {
        i += 1;
    }
    if slice.get(i).is_some_and(|t| word_eq(t, "KEY") || word_eq(t, "INDEX")) {
        i += 1;
    }
    if let Some(tok) = slice.get(i).filter(|t| !matches!(t.token, Token::LParen) && !word_eq(t, "USING")) {
        return token_identifier_value(&tok.token).unwrap_or("").to_string();
    }
    String::new()
}

fn index_element_has_functional_key_part(slice: &[&TokenWithSpan]) -> bool {
    let Some(open) = slice.iter().position(|t| matches!(t.token, Token::LParen)) else {
        return false;
    };
    let mut depth = 1i32;
    let mut key_part_start = true;
    for tok in &slice[open + 1..] {
        match tok.token {
            Token::LParen => {
                if depth == 1 && key_part_start {
                    return true;
                }
                depth += 1;
                key_part_start = false;
            }
            Token::RParen => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            Token::Comma if depth == 1 => {
                key_part_start = true;
            }
            _ => {
                if depth == 1 {
                    key_part_start = false;
                }
            }
        }
    }
    false
}

fn line_indent_start(sql: &str, offset: usize) -> usize {
    let bytes = sql.as_bytes();
    let mut cur = offset;
    while cur > 0 && matches!(bytes[cur - 1], b' ' | b'\t') {
        cur -= 1;
    }
    cur
}

fn consume_trailing_newline(sql: &str, offset: usize) -> usize {
    let rest = &sql[offset..];
    let spaces = rest.bytes().take_while(|b| matches!(b, b' ' | b'\t')).count();
    let after_spaces = offset + spaces;
    if sql[after_spaces..].starts_with("\r\n") {
        after_spaces + 2
    } else if sql[after_spaces..].starts_with('\n') {
        after_spaces + 1
    } else {
        offset
    }
}

/// Token-safe collation/charset adaptation for non-CREATE TABLE MySQL statements
/// (`CREATE VIEW`, `CREATE FUNCTION`, `CREATE PROCEDURE`, `CREATE TRIGGER`, etc.).
pub fn adapt_mysql_general_ddl(
    sql: &str,
    object_name: &str,
    target: MysqlServerVersion,
    preferred_target_collation: Option<&str>,
) -> (String, VersionCompatReport) {
    let mut report = VersionCompatReport::default();
    let scan_sql = unmask_versioned_comment_delimiters_for_scan(sql);
    let Ok(raw_tokens) = Tokenizer::new(&MySqlDialect {}, &scan_sql).tokenize_with_location() else {
        return (sql.to_string(), report);
    };
    let loc = LocationIndex::new(sql);
    let ctx = DdlAdaptContext { sql, loc: &loc, target, preferred_target_collation, table: object_name };
    let code_tokens: Vec<&TokenWithSpan> =
        raw_tokens.iter().filter(|t| !matches!(t.token, Token::Whitespace(_))).collect();
    let mut edits = Vec::new();
    let mut i = 0usize;
    while i < code_tokens.len() {
        if let Some(next_idx) = try_adapt_collation_at(&ctx, &code_tokens, i, "", &mut edits, &mut report) {
            i = next_idx;
            continue;
        }
        if let Some(next_idx) = try_adapt_charset_at(&ctx, &code_tokens, i, "", &mut edits, &mut report) {
            i = next_idx;
            continue;
        }
        i += 1;
    }
    (apply_edits(sql, edits), report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mysql_and_mariadb_versions_and_ignores_spoofed_engines() {
        assert_eq!(
            parse_mysql_server_version("5.6.51"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::Mysql, major: 5, minor: 6, patch: 51 })
        );
        assert_eq!(
            parse_mysql_server_version("5.7.44-log"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::Mysql, major: 5, minor: 7, patch: 44 })
        );
        assert_eq!(
            parse_mysql_server_version("5.7.44-0ubuntu0.18.04.1"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::Mysql, major: 5, minor: 7, patch: 44 })
        );
        assert_eq!(
            parse_mysql_server_version("8.0.36"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::Mysql, major: 8, minor: 0, patch: 36 })
        );
        assert_eq!(
            parse_mysql_server_version("8.4.3"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::Mysql, major: 8, minor: 4, patch: 3 })
        );
        assert_eq!(
            parse_mysql_server_version("10.6.17-MariaDB"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::MariaDb, major: 10, minor: 6, patch: 17 })
        );
        assert_eq!(
            parse_mysql_server_version("5.5.5-10.11.6-MariaDB-1:10.11.6+maria~ubu2204"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::MariaDb, major: 10, minor: 11, patch: 6 })
        );
        assert_eq!(
            parse_mysql_server_version("11.4.2-MariaDB"),
            Some(MysqlServerVersion { flavor: MysqlServerFlavor::MariaDb, major: 11, minor: 4, patch: 2 })
        );

        // Non-MySQL wire-compatible servers must return None to avoid false downgrades.
        for banner in [
            "",
            "   ",
            "5.1.0",
            "5.7.25-OceanBase_CE-v4.2.1.0",
            "5.7.25-TiDB-v7.5.1",
            "8.0.11-TiDB-v8.1.0",
            "5.7.99-Doris-2.1.0",
            "StarRocks version 3.3.1",
            "5.7.32-SingleStore",
            "5.6.29-mycat",
            "8.0.33-Dolt",
            "not-a-version",
        ] {
            assert_eq!(parse_mysql_server_version(banner), None, "banner must not match: {banner}");
        }
    }

    #[test]
    fn maps_mysql8_collations_and_charsets_only_when_unsupported() {
        let v57 = parse_mysql_server_version("5.7.44").unwrap();
        let v8028 = parse_mysql_server_version("8.0.28").unwrap();
        let v8036 = parse_mysql_server_version("8.0.36").unwrap();
        let maria106 = parse_mysql_server_version("10.6.17-MariaDB").unwrap();
        let maria1011 = parse_mysql_server_version("10.11.6-MariaDB").unwrap();

        assert_eq!(adapt_collation_name("utf8mb4_0900_ai_ci", v57, None).as_deref(), Some("utf8mb4_unicode_ci"));
        assert_eq!(
            adapt_collation_name("utf8mb4_0900_ai_ci", v57, Some("utf8mb4_general_ci")).as_deref(),
            Some("utf8mb4_general_ci")
        );
        // Case-sensitive collations must never downgrade to _ci even when preferred is _ci.
        assert_eq!(
            adapt_collation_name("utf8mb4_0900_as_cs", v57, Some("utf8mb4_general_ci")).as_deref(),
            Some("utf8mb4_bin")
        );
        assert_eq!(adapt_collation_name("utf8mb4_0900_bin", v57, None).as_deref(), Some("utf8mb4_bin"));
        assert_eq!(adapt_collation_name("utf8mb3_general_ci", v57, None).as_deref(), Some("utf8_general_ci"));
        assert_eq!(adapt_collation_name("utf8mb3_tolower_ci", v57, None).as_deref(), Some("utf8_general_ci"));
        assert_eq!(adapt_charset_name("utf8mb3", v57).as_deref(), Some("utf8"));

        // MySQL 8.0.28 supports 0900 but not utf8mb3_* collation names (added in 8.0.30).
        assert_eq!(adapt_collation_name("utf8mb4_0900_ai_ci", v8028, None), None);
        assert_eq!(adapt_collation_name("utf8mb3_general_ci", v8028, None).as_deref(), Some("utf8_general_ci"));

        // MySQL 8.0.36 supports everything from MySQL 8.0, but not MariaDB uca1400.
        assert_eq!(adapt_collation_name("utf8mb4_0900_ai_ci", v8036, None), None);
        assert_eq!(adapt_collation_name("utf8mb3_general_ci", v8036, None), None);
        assert_eq!(adapt_collation_name("utf8mb4_uca1400_ai_ci", v8036, None).as_deref(), Some("utf8mb4_unicode_ci"));
        assert_eq!(adapt_collation_name("utf8mb4_uca1400_as_cs", v8036, None).as_deref(), Some("utf8mb4_bin"));

        // MariaDB 10.6 supports utf8mb3_* but not 0900 or uca1400; MariaDB 10.11 supports uca1400.
        assert_eq!(adapt_collation_name("utf8mb4_0900_ai_ci", maria106, None).as_deref(), Some("utf8mb4_unicode_ci"));
        assert_eq!(adapt_collation_name("utf8mb3_general_ci", maria106, None), None);
        assert_eq!(
            adapt_collation_name("utf8mb4_uca1400_ai_ci", maria106, None).as_deref(),
            Some("utf8mb4_unicode_ci")
        );
        assert_eq!(adapt_collation_name("utf8mb4_uca1400_ai_ci", maria1011, None), None);
    }

    #[test]
    fn adapts_mysql8_create_table_for_57_without_corrupting_literals_or_comments() {
        let v57 = parse_mysql_server_version("5.7.44").unwrap();
        let sql = "\
CREATE TABLE `orders` (
  `id` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT (uuid()),
  `invisible` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci NOT NULL COMMENT 'COLLATE utf8mb4_0900_ai_ci DEFAULT (uuid()) INVISIBLE SRID 4326',
  `secret` varchar(64) /*!80023 INVISIBLE */ DEFAULT NULL,
  `loc` point NOT NULL /*!80003 SRID 4326 */,
  `created_at` datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  PRIMARY KEY (`id`),
  KEY `idx_code` (`invisible`(16)) /*!80000 INVISIBLE */,
  KEY `idx_lower` ((lower(`invisible`))),
  CONSTRAINT `orders_chk_1` CHECK ((`invisible` <> '')) /*!80016 NOT ENFORCED */
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci /*!80016 ENCRYPTION='N' */";

        let (adapted, report) = adapt_mysql_create_table_ddl(sql, "orders", v57, None);
        let expected_comment_literal = "COMMENT 'COLLATE utf8mb4_0900_ai_ci DEFAULT (uuid()) INVISIBLE SRID 4326'";
        let without_comment_literal = adapted.replace(expected_comment_literal, "");
        assert!(!without_comment_literal.contains("COLLATE utf8mb4_0900_ai_ci"), "{adapted}");
        assert!(!without_comment_literal.contains("COLLATE=utf8mb4_0900_ai_ci"), "{adapted}");
        assert!(!without_comment_literal.contains("utf8mb3"), "{adapted}");
        assert!(!without_comment_literal.contains("DEFAULT (uuid())"), "{adapted}");
        assert!(!adapted.contains("/*!80023"), "{adapted}");
        assert!(!adapted.contains("/*!80003"), "{adapted}");
        assert!(!adapted.contains("/*!80000"), "{adapted}");
        assert!(!adapted.contains("/*!80016"), "{adapted}");
        assert!(!adapted.contains("idx_lower"), "{adapted}");
        assert!(
            adapted.contains("`id` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,"),
            "{adapted}"
        );
        assert!(adapted.contains("DEFAULT CURRENT_TIMESTAMP"), "{adapted}");
        assert!(adapted.contains("KEY `idx_code` (`invisible`(16)),"), "{adapted}");
        assert!(adapted.contains("COLLATE=utf8mb4_unicode_ci"), "{adapted}");
        // Literal inside COMMENT and column literally named `invisible` must be untouched!
        assert!(
            adapted.contains(&format!(
                "`invisible` varchar(64) CHARACTER SET utf8 COLLATE utf8_general_ci NOT NULL {expected_comment_literal}"
            )),
            "{adapted}"
        );
        // Should parse cleanly as SQL!
        sqlparser::parser::Parser::parse_sql(&MySqlDialect {}, &adapted)
            .unwrap_or_else(|err| panic!("Adapted SQL must parse cleanly: {err}\n{adapted}"));
        assert!(report.warnings.iter().any(|w| w.source_type == "utf8mb4_0900_ai_ci"));
        assert!(report.warnings.iter().any(|w| w.source_type == "DEFAULT (uuid())" && w.risk == "high"));
        assert!(report.warnings.iter().any(|w| w.source_type == "FUNCTIONAL INDEX" && w.risk == "high"));
        assert!(report.warnings.iter().any(|w| w.source_type == "CHECK"));
    }

    #[test]
    fn preserves_mysql8_create_table_untouched_when_target_is_mysql8() {
        let v80 = parse_mysql_server_version("8.0.36").unwrap();
        let sql = "\
CREATE TABLE `orders` (
  `id` char(36) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT (uuid()),
  `code` varchar(64) COLLATE utf8mb3_general_ci NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_code` (`code`) /*!80000 INVISIBLE */,
  KEY `idx_lower` ((lower(`code`))),
  CONSTRAINT `orders_chk_1` CHECK ((`code` <> '')) /*!80016 NOT ENFORCED */
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci";

        let (adapted, report) = adapt_mysql_create_table_ddl(sql, "orders", v80, None);
        assert_eq!(adapted, sql);
        assert!(report.comments.is_empty());
        assert!(report.warnings.is_empty());
    }

    #[test]
    fn removes_trailing_and_consecutive_functional_indexes_with_valid_commas() {
        let v57 = parse_mysql_server_version("5.7.44").unwrap();
        let sql = "\
CREATE TABLE `users` (
  `id` bigint NOT NULL,
  `email` varchar(128) COLLATE utf8mb4_0900_as_cs NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_lower_email` ((lower(`email`))),
  UNIQUE KEY `uk_upper_email` ((upper(`email`)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci";

        let (adapted, report) = adapt_mysql_create_table_ddl(sql, "users", v57, None);
        assert!(!adapted.contains("idx_lower_email"), "{adapted}");
        assert!(!adapted.contains("uk_upper_email"), "{adapted}");
        assert!(adapted.contains("COLLATE utf8mb4_bin"), "{adapted}");
        assert!(adapted.contains("PRIMARY KEY (`id`)\n)"), "{adapted}");
        sqlparser::parser::Parser::parse_sql(&MySqlDialect {}, &adapted)
            .unwrap_or_else(|err| panic!("Adapted SQL must parse cleanly: {err}\n{adapted}"));
        assert_eq!(report.warnings.iter().filter(|w| w.source_type == "FUNCTIONAL INDEX").count(), 2);
    }

    #[test]
    fn adapts_mysql8_ddl_for_mysql56_and_mariadb106_accurately() {
        let v56 = parse_mysql_server_version("5.6.51").unwrap();
        let maria106 = parse_mysql_server_version("10.6.17-MariaDB").unwrap();
        let sql = "\
CREATE TABLE `events` (
  `id` char(36) NOT NULL DEFAULT (uuid()),
  `payload` json DEFAULT NULL COMMENT '中文备注 COLLATE utf8mb4_0900_ai_ci',
  `code` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci INVISIBLE,
  `loc` point NOT NULL SRID 4326,
  PRIMARY KEY (`id`),
  KEY `idx_code` (`code`) INVISIBLE,
  KEY `idx_expr` ((lower(`code`))),
  CONSTRAINT `chk_code` CHECK ((`code` <> '')) NOT ENFORCED
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci ENCRYPTION='Y'";

        // MySQL 5.6: JSON -> longtext, DEFAULT (uuid()) omitted, utf8mb3 -> utf8, INVISIBLE/SRID/ENCRYPTION removed.
        let (adapted_56, report_56) = adapt_mysql_create_table_ddl(sql, "events", v56, None);
        assert!(
            adapted_56.contains("`payload` longtext DEFAULT NULL COMMENT '中文备注 COLLATE utf8mb4_0900_ai_ci'"),
            "{adapted_56}"
        );
        assert!(!adapted_56.contains("DEFAULT (uuid())"), "{adapted_56}");
        assert!(!adapted_56.contains("utf8mb3"), "{adapted_56}");
        assert!(!adapted_56.contains("INVISIBLE"), "{adapted_56}");
        assert!(!adapted_56.contains("SRID 4326"), "{adapted_56}");
        assert!(!adapted_56.contains("ENCRYPTION"), "{adapted_56}");
        assert!(!adapted_56.contains("NOT ENFORCED"), "{adapted_56}");
        assert!(!adapted_56.contains("idx_expr"), "{adapted_56}");
        sqlparser::parser::Parser::parse_sql(&MySqlDialect {}, &adapted_56)
            .unwrap_or_else(|err| panic!("5.6 SQL must parse: {err}\n{adapted_56}"));
        assert!(report_56.warnings.iter().any(|w| w.source_type == "json" && w.target_type == "longtext"));

        // MariaDB 10.6: preserves JSON, DEFAULT (uuid()), utf8mb3_general_ci, column INVISIBLE;
        // still downgrades 0900 collation and removes index INVISIBLE, functional index, SRID, NOT ENFORCED, ENCRYPTION.
        let (adapted_maria, _report_maria) = adapt_mysql_create_table_ddl(sql, "events", maria106, None);
        assert!(adapted_maria.contains("`payload` json"), "{adapted_maria}");
        assert!(adapted_maria.contains("DEFAULT (uuid())"), "{adapted_maria}");
        assert!(
            adapted_maria.contains("CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci INVISIBLE"),
            "{adapted_maria}"
        );
        assert!(adapted_maria.contains("COLLATE=utf8mb4_unicode_ci"), "{adapted_maria}");
        assert!(!adapted_maria.contains("KEY `idx_code` (`code`) INVISIBLE"), "{adapted_maria}");
        assert!(!adapted_maria.contains("idx_expr"), "{adapted_maria}");
        assert!(!adapted_maria.contains("SRID 4326"), "{adapted_maria}");
        assert!(!adapted_maria.contains("ENCRYPTION"), "{adapted_maria}");
        assert!(!adapted_maria.contains("NOT ENFORCED"), "{adapted_maria}");
    }

    #[test]
    fn adapts_view_and_routine_collations_without_touching_string_literals() {
        let v57 = parse_mysql_server_version("5.7.44").unwrap();
        let view_sql = "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` VIEW `v_users` AS SELECT `name` COLLATE utf8mb4_0900_ai_ci AS `n`, 'COLLATE utf8mb4_0900_ai_ci' AS `literal` FROM `users`";
        let (adapted, report) = adapt_mysql_general_ddl(view_sql, "v_users", v57, None);
        assert!(adapted.contains("`name` COLLATE utf8mb4_unicode_ci AS `n`"), "{adapted}");
        assert!(adapted.contains("'COLLATE utf8mb4_0900_ai_ci' AS `literal`"), "{adapted}");
        assert_eq!(report.warnings.len(), 1);
    }
}

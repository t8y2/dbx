use std::borrow::Cow;

/// Normalize B-mode source identifiers before PostgreSQL table DDL planning.
pub(super) fn normalize_opengauss_ddl(sql: &str) -> Cow<'_, str> {
    requote_identifiers(sql, '`', '"')
}

/// Render PostgreSQL table DDL for an openGauss target. The input must use PG
/// lexical rules, where double quotes delimit identifiers. Never pass user SQL.
pub(crate) fn quote_postgres_ddl<'a>(sql: &'a str, target_quote: Option<&str>) -> Cow<'a, str> {
    if target_quote == Some("`") {
        requote_identifiers(sql, '"', '`')
    } else {
        Cow::Borrowed(sql)
    }
}

/// Adapt PostgreSQL/openGauss DDL emitted under `source_quote` to execute on a
/// `target_quote` database while preserving string literals, dollar quotes, and
/// comments. Never pass arbitrary user SQL.
pub(crate) fn adapt_postgres_ddl<'a>(
    sql: &'a str,
    source_quote: Option<&str>,
    target_quote: Option<&str>,
) -> Cow<'a, str> {
    let normalized = if source_quote == Some("`") { normalize_opengauss_ddl(sql) } else { Cow::Borrowed(sql) };
    if target_quote == Some("`") {
        match normalized {
            Cow::Borrowed(sql) => quote_postgres_ddl(sql, target_quote),
            Cow::Owned(sql) => Cow::Owned(quote_postgres_ddl(&sql, target_quote).into_owned()),
        }
    } else {
        normalized
    }
}

/// Returns true when `sql` contains a double-quoted token in identifier
/// position (not a B-mode value literal on the RHS of a comparison against a
/// non-literal expression or inside a non-literal `[NOT] IN (...)` value list)
/// whose unquoted name matches one of `columns`, ignoring string literals,
/// comments, and backtick identifiers.
///
/// Used when openGauss B-mode table export overrides a missing or stale `"`
/// request quote: stale A-mode DataGrid clauses such as `"Status" = 'active'`,
/// `('inactive') <> "Status"`, or `"Status" DESC` are caught before B mode
/// silently evaluates them as string comparisons, while valid manual B-mode
/// filters such as `status = "active"` or `` `channel` IN ("email", "sms") ``
/// pass through untouched.
pub(crate) fn sql_has_conflicting_double_quoted_column(sql: &str, columns: &[String]) -> bool {
    if columns.is_empty() {
        return false;
    }
    let tokens = tokenize_filter_sql(sql);
    tokens.iter().enumerate().any(|(idx, token)| {
        let FilterToken::DoubleQuoted(raw) = token else {
            return false;
        };
        if double_quoted_token_is_value_position(&tokens, idx) {
            return false;
        }
        let unquoted = super::unquote_postgres_identifier(raw);
        columns.iter().any(|column| column == &unquoted)
    })
}

/// Returns true when `sql` contains any double-quoted token in identifier
/// position (outside B-mode comparison-RHS and `[NOT] IN (...)` literal lists).
pub(crate) fn sql_has_double_quoted_identifier(sql: &str) -> bool {
    let tokens = tokenize_filter_sql(sql);
    tokens.iter().enumerate().any(|(idx, token)| {
        matches!(token, FilterToken::DoubleQuoted(_)) && !double_quoted_token_is_value_position(&tokens, idx)
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FilterToken<'a> {
    SingleQuoted,
    Number,
    DoubleQuoted(&'a str),
    BacktickQuoted,
    Word(&'a str),
    ComparisonOp,
    LParen,
    RParen,
    Comma,
    Sign,
    Other,
}

fn tokenize_filter_sql(sql: &str) -> Vec<FilterToken<'_>> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        if byte.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if byte == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i = super::scan_line_comment(bytes, i);
            continue;
        }
        if byte == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i = super::scan_block_comment(bytes, i);
            continue;
        }
        if byte == b'"' {
            let end = super::scan_quoted_identifier(bytes, i);
            if end > i + 1 && bytes[end - 1] == b'"' {
                tokens.push(FilterToken::DoubleQuoted(&sql[i..end]));
            } else {
                tokens.push(FilterToken::Other);
            }
            i = end;
            continue;
        }
        if byte == b'`' {
            i = super::scan_quoted_identifier(bytes, i);
            tokens.push(FilterToken::BacktickQuoted);
            continue;
        }
        if let Some(end) = super::pg_non_code_span_end(sql, i) {
            tokens.push(FilterToken::SingleQuoted);
            i = end;
            continue;
        }
        if byte.is_ascii_digit() {
            let mut end = i + 1;
            while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == b'.') {
                end += 1;
            }
            tokens.push(FilterToken::Number);
            i = end;
            continue;
        }
        if super::is_sql_identifier_byte(byte) {
            let mut end = i + 1;
            while end < bytes.len() && super::is_sql_identifier_byte(bytes[end]) {
                end += 1;
            }
            tokens.push(FilterToken::Word(&sql[i..end]));
            i = end;
            continue;
        }
        match byte {
            b'(' => {
                tokens.push(FilterToken::LParen);
                i += 1;
            }
            b')' => {
                tokens.push(FilterToken::RParen);
                i += 1;
            }
            b',' => {
                tokens.push(FilterToken::Comma);
                i += 1;
            }
            b'+' | b'-' => {
                tokens.push(FilterToken::Sign);
                i += 1;
            }
            b'=' => {
                tokens.push(FilterToken::ComparisonOp);
                i += 1;
            }
            b'<' => {
                i += if matches!(bytes.get(i + 1), Some(b'=' | b'>')) { 2 } else { 1 };
                tokens.push(FilterToken::ComparisonOp);
            }
            b'>' => {
                i += if bytes.get(i + 1) == Some(&b'=') { 2 } else { 1 };
                tokens.push(FilterToken::ComparisonOp);
            }
            b'!' if bytes.get(i + 1) == Some(&b'=') => {
                tokens.push(FilterToken::ComparisonOp);
                i += 2;
            }
            _ => {
                tokens.push(FilterToken::Other);
                i += 1;
            }
        }
    }
    tokens
}

fn token_is_literal_keyword(token: FilterToken<'_>) -> bool {
    matches!(
        token,
        FilterToken::Word(word)
            if word.eq_ignore_ascii_case("NULL")
                || word.eq_ignore_ascii_case("TRUE")
                || word.eq_ignore_ascii_case("FALSE")
    )
}

fn token_is_in_list_value(token: FilterToken<'_>) -> bool {
    matches!(
        token,
        FilterToken::SingleQuoted
            | FilterToken::DoubleQuoted(_)
            | FilterToken::Number
            | FilterToken::Sign
            | FilterToken::Comma
    ) || token_is_literal_keyword(token)
}

fn slice_is_literal_expression(slice: &[FilterToken<'_>]) -> bool {
    if slice.is_empty() {
        return false;
    }
    if slice.first() == Some(&FilterToken::LParen) && slice.last() == Some(&FilterToken::RParen) {
        let mut depth = 0usize;
        let mut outer_matches_end = true;
        for (idx, token) in slice.iter().enumerate() {
            match token {
                FilterToken::LParen => depth += 1,
                FilterToken::RParen => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 && idx + 1 < slice.len() {
                        outer_matches_end = false;
                        break;
                    }
                }
                _ => {}
            }
        }
        if outer_matches_end && depth == 0 {
            return slice_is_literal_expression(&slice[1..slice.len() - 1]);
        }
    }
    match slice {
        [FilterToken::SingleQuoted] | [FilterToken::Number] => true,
        [FilterToken::Sign, FilterToken::Number] => true,
        [token] => token_is_literal_keyword(*token),
        _ => false,
    }
}

fn word_is_expression_prefix_keyword(word: &str) -> bool {
    word.eq_ignore_ascii_case("AND")
        || word.eq_ignore_ascii_case("OR")
        || word.eq_ignore_ascii_case("NOT")
        || word.eq_ignore_ascii_case("WHERE")
        || word.eq_ignore_ascii_case("ON")
        || word.eq_ignore_ascii_case("HAVING")
        || word.eq_ignore_ascii_case("WHEN")
        || word.eq_ignore_ascii_case("THEN")
        || word.eq_ignore_ascii_case("ELSE")
        || word.eq_ignore_ascii_case("CASE")
        || word.eq_ignore_ascii_case("SELECT")
}

fn lhs_ends_with_literal(tokens: &[FilterToken<'_>], end: usize) -> bool {
    if end == 0 {
        return false;
    }
    match tokens[end - 1] {
        FilterToken::SingleQuoted | FilterToken::Number => true,
        token if token_is_literal_keyword(token) => true,
        FilterToken::RParen => {
            let mut depth = 0usize;
            let mut open_idx = None;
            for idx in (0..end).rev() {
                match tokens[idx] {
                    FilterToken::RParen => depth += 1,
                    FilterToken::LParen => {
                        depth -= 1;
                        if depth == 0 {
                            open_idx = Some(idx);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            let Some(open_idx) = open_idx else {
                return false;
            };
            let preceded_by_callee = open_idx > 0
                && match tokens[open_idx - 1] {
                    FilterToken::Word(word) => !word_is_expression_prefix_keyword(word),
                    FilterToken::BacktickQuoted | FilterToken::DoubleQuoted(_) => true,
                    _ => false,
                };
            !preceded_by_callee && slice_is_literal_expression(&tokens[open_idx + 1..end - 1])
        }
        _ => false,
    }
}

fn double_quoted_token_is_value_position(tokens: &[FilterToken<'_>], index: usize) -> bool {
    if index == 0 {
        return false;
    }
    // 1) Comparison RHS: `<non-literal> (= | != | <> | < | > | <= | >= | [NOT] LIKE | [NOT] ILIKE) "val"`.
    match tokens[index - 1] {
        FilterToken::ComparisonOp => return !lhs_ends_with_literal(tokens, index - 1),
        FilterToken::Word(word) if word.eq_ignore_ascii_case("LIKE") || word.eq_ignore_ascii_case("ILIKE") => {
            let lhs_end = if index >= 2
                && matches!(tokens[index - 2], FilterToken::Word(prev) if prev.eq_ignore_ascii_case("NOT"))
            {
                index - 2
            } else {
                index - 1
            };
            return !lhs_ends_with_literal(tokens, lhs_end);
        }
        _ => {}
    }
    // 2) Value list item: `<non-literal> [NOT] IN ("email", "sms")`.
    let mut scan = index;
    while scan > 0 {
        scan -= 1;
        match tokens[scan] {
            FilterToken::LParen => {
                if scan > 0 && matches!(tokens[scan - 1], FilterToken::Word(word) if word.eq_ignore_ascii_case("IN")) {
                    let lhs_end = if scan >= 2
                        && matches!(tokens[scan - 2], FilterToken::Word(prev) if prev.eq_ignore_ascii_case("NOT"))
                    {
                        scan - 2
                    } else {
                        scan - 1
                    };
                    return lhs_end > 0 && !lhs_ends_with_literal(tokens, lhs_end);
                }
                return false;
            }
            token if token_is_in_list_value(token) => continue,
            _ => return false,
        }
    }
    false
}

/// Returns true when `sql` contains `conflicting_quote` (`"` or `` ` ``) in
/// SQL code position, skipping string literals, comments, and identifiers
/// delimited with `target_quote`.
pub(crate) fn sql_contains_conflicting_quote(sql: &str, conflicting_quote: u8, target_quote: u8) -> bool {
    if conflicting_quote == target_quote {
        return false;
    }
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        if byte == conflicting_quote {
            return true;
        }
        if byte == target_quote {
            i = super::scan_quoted_identifier(bytes, i);
            continue;
        }
        if let Some(end) = super::pg_non_code_span_end(sql, i) {
            i = end;
            continue;
        }
        i += 1;
    }
    false
}

fn requote_identifiers(sql: &str, from: char, to: char) -> Cow<'_, str> {
    let bytes = sql.as_bytes();
    let mut rendered = String::new();
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        let end = if bytes[i] == b'`' {
            super::scan_quoted_identifier(bytes, i)
        } else {
            super::pg_non_code_span_end(sql, i).unwrap_or(i + 1)
        };
        if bytes[i] == from as u8 {
            if end <= i + 1 || bytes[end - 1] != bytes[i] {
                return Cow::Borrowed(sql);
            }
            rendered.push_str(&sql[copied..i]);
            rendered.push(to);
            let mut name = sql[i + 1..end - 1].chars();
            while let Some(ch) = name.next() {
                // Decode doubled source delimiters and escape target delimiters.
                if ch == from && name.next() != Some(from) {
                    return Cow::Borrowed(sql);
                }
                if ch == to {
                    rendered.push(to);
                }
                rendered.push(ch);
            }
            rendered.push(to);
            copied = end;
        }
        i = end;
    }
    if copied == 0 {
        return Cow::Borrowed(sql);
    }
    rendered.push_str(&sql[copied..]);
    Cow::Owned(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opengauss_ddl_preserves_names_and_literals_in_both_directions() {
        let pg = r#"CREATE TABLE "public"."a`""b" (
    "owner's" text DEFAULT 'it''s "public".`a`', -- "column"
    "列" text DEFAULT E'can\'t "quote" `this`',
    "order" text DEFAULT $tag$ "public" `keep` $tag$
); /* "outer" /* `inner` */ */
COMMENT ON TABLE "public"."a`""b" IS 'C:\';"#;
        let b = r#"CREATE TABLE `public`.`a``"b` (
    `owner's` text DEFAULT 'it''s "public".`a`', -- "column"
    `列` text DEFAULT E'can\'t "quote" `this`',
    `order` text DEFAULT $tag$ "public" `keep` $tag$
); /* "outer" /* `inner` */ */
COMMENT ON TABLE `public`.`a``"b` IS 'C:\';"#;
        assert_eq!(quote_postgres_ddl(pg, Some("`")), b);
        assert_eq!(normalize_opengauss_ddl(b), pg);
        assert_eq!(quote_postgres_ddl(b, Some("`")), b);
        assert_eq!(quote_postgres_ddl(pg, Some("\"")), pg);
        assert_eq!(quote_postgres_ddl(pg, None), pg);
    }

    #[test]
    fn adapt_postgres_ddl_handles_mixed_modes_and_mixed_quotes() {
        let mixed = r#"ALTER TABLE `public`.`a``"b` OWNER TO "role`1""#;
        assert_eq!(
            adapt_postgres_ddl(mixed, Some("`"), Some("`")),
            r#"ALTER TABLE `public`.`a``"b` OWNER TO `role``1`"#
        );
        assert_eq!(
            adapt_postgres_ddl(mixed, Some("`"), Some("\"")),
            r#"ALTER TABLE "public"."a`""b" OWNER TO "role`1""#
        );
        assert_eq!(adapt_postgres_ddl(mixed, Some("`"), None), r#"ALTER TABLE "public"."a`""b" OWNER TO "role`1""#);

        let policy = r#"CREATE POLICY "p" ON "public"."t" FOR SELECT USING (("name" = '"public"'))"#;
        assert_eq!(
            adapt_postgres_ddl(policy, None, Some("`")),
            r#"CREATE POLICY `p` ON `public`.`t` FOR SELECT USING ((`name` = '"public"'))"#
        );
        assert_eq!(adapt_postgres_ddl(policy, None, None), policy);
    }

    #[test]
    fn dollar_signs_inside_unquoted_identifiers_do_not_start_dollar_quotes() {
        let pg = r#"CREATE TABLE "public"."t" (a$$b text, 列$$c text, "order" int DEFAULT $$ "keep" $$);"#;
        let b = r#"CREATE TABLE `public`.`t` (a$$b text, 列$$c text, `order` int DEFAULT $$ "keep" $$);"#;
        assert_eq!(quote_postgres_ddl(pg, Some("`")), b);
        assert_eq!(normalize_opengauss_ddl(b), pg);
    }

    #[test]
    fn conflicting_quote_scanner_ignores_literals_comments_and_target_identifiers() {
        assert!(sql_contains_conflicting_quote(r#""Status" = 'active'"#, b'"', b'`'));
        assert!(sql_contains_conflicting_quote(r#"a$$b = 1 AND "Status" = 'active'"#, b'"', b'`'));
        assert!(!sql_contains_conflicting_quote(r#"status = 'a"b'"#, b'"', b'`'));
        assert!(!sql_contains_conflicting_quote(r#"status = E'a\"b'"#, b'"', b'`'));
        assert!(!sql_contains_conflicting_quote(r#"status = $$"Status"$$"#, b'"', b'`'));
        assert!(!sql_contains_conflicting_quote(r#"`a"b` = 'active' -- "Status""#, b'"', b'`'));
        assert!(!sql_contains_conflicting_quote(r#"`Status` = 'active' /* "Status" */"#, b'"', b'`'));
        assert!(sql_contains_conflicting_quote("`Status` = 'active'", b'`', b'"'));
        assert!(!sql_contains_conflicting_quote(r#""a`b" = 'active'"#, b'`', b'"'));

        let cols = vec![
            "id".to_string(),
            "Status".to_string(),
            "status".to_string(),
            "a$$b".to_string(),
            "email".to_string(),
            "channel".to_string(),
        ];
        assert!(sql_has_conflicting_double_quoted_column(r#""Status" = 'active'"#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"'active' = "Status""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"'inactive' <> "Status""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"('inactive') <> "Status""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"(('inactive')) <> "Status""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"'inactive' /* comment */ <> "Status""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column("'inactive' -- comment\n <> \"Status\"", &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"(10) < "id""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"10 < "id""#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#""channel" IN ('email', 'sms')"#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"'email' IN ("email", "Status")"#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"a$$b = 1 AND "Status" = 'active'"#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#"LOWER("Status") = 'active'"#, &cols));
        assert!(sql_has_conflicting_double_quoted_column(r#""Status" DESC"#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status = "active""#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status = /* note */ "active""#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status != "active""#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status = "status""#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status LIKE "Status""#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status NOT LIKE "Status""#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"status IN ("active", "pending")"#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"`channel` IN ("email", "sms")"#, &cols));
        assert!(!sql_has_conflicting_double_quoted_column(r#"channel NOT IN ("email", "sms")"#, &cols));
        assert!(!sql_has_double_quoted_identifier(r#"`channel` IN ("email", "sms")"#));
        assert!(sql_has_double_quoted_identifier(r#"('inactive') <> "Status""#));
        assert!(!sql_has_conflicting_double_quoted_column(r#"`Status` = "active" -- "Status""#, &cols));
    }
}

//! Read only the partition grammar in a server-produced CREATE. Unknown options
//! must block rewriting; PARTITION_DESCRIPTION alone is not a lossless input.
use super::super::{
    column_format::{column_data_type, mysql_generated_clause},
    dialect::StructureDialect,
    util::{format_default_for_sql, mysql_temporal_default_carries_on_update, normalize_default, quote_string},
    TableStructureSqlOptions,
};
use super::{
    definition::no_backslash, id, validate, Atom, Definition, Item, Method, PartitionCatalog, Strategy, Subpartition,
};
use sqlparser::{
    dialect::{Dialect, MySqlDialect},
    parser::Parser,
    tokenizer::{Token, Tokenizer, Whitespace},
};

#[derive(Debug)]
struct CatalogDialect {
    escapes: bool,
    server_ddl: bool,
}
impl Dialect for CatalogDialect {
    fn is_identifier_start(&self, c: char) -> bool {
        MySqlDialect {}.is_identifier_start(c)
    }
    fn is_identifier_part(&self, c: char) -> bool {
        MySqlDialect {}.is_identifier_part(c)
    }
    fn is_delimited_identifier_start(&self, c: char) -> bool {
        c == '`'
    }
    fn supports_string_literal_backslash_escape(&self) -> bool {
        self.escapes
    }
    fn supports_multiline_comment_hints(&self) -> bool {
        // Only SHOW CREATE may contain executable version comments. A draft
        // must not be able to introduce conditional grammar into a CREATE.
        self.server_ddl
    }
    fn ignores_wildcard_escapes(&self) -> bool {
        true
    }
}

fn lex(input: &str, escapes: bool, server_ddl: bool) -> Result<Vec<Token>, String> {
    let dialect = CatalogDialect { escapes, server_ddl };
    let tokens =
        Tokenizer::new(&dialect, input).tokenize().map_err(|_| "Cannot tokenize MySQL partition definition")?;
    tokens
        .into_iter()
        .filter_map(|t| match t {
            Token::Whitespace(Whitespace::Space | Whitespace::Tab | Whitespace::Newline) => None,
            Token::Whitespace(_) => Some(Err("Unexpected comment in MySQL partition definition".into())),
            _ => Some(Ok(t)),
        })
        .collect()
}
fn keyword(token: &Token, value: &str) -> bool {
    matches!(token,Token::Word(word) if word.quote_style.is_none() && word.value.eq_ignore_ascii_case(value))
}
struct Reader<'a>(&'a [Token]);
impl Reader<'_> {
    fn take(&mut self) -> Result<&Token, String> {
        let (first, rest) = self.0.split_first().ok_or("Incomplete MySQL partition definition")?;
        self.0 = rest;
        Ok(first)
    }
    fn eat(&mut self, token: Token) -> bool {
        if self.0.first() == Some(&token) {
            self.0 = &self.0[1..];
            true
        } else {
            false
        }
    }
    fn word(&mut self, value: &str) -> bool {
        if self.0.first().is_some_and(|t| keyword(t, value)) {
            self.0 = &self.0[1..];
            true
        } else {
            false
        }
    }
    fn require(&mut self, token: Token) -> Result<(), String> {
        if self.eat(token) {
            Ok(())
        } else {
            Err("Malformed MySQL partition definition".into())
        }
    }
    fn need(&mut self, word: &str) -> Result<(), String> {
        if self.word(word) {
            Ok(())
        } else {
            Err(format!("Expected {word} in MySQL partition definition"))
        }
    }
    fn name(&mut self) -> Result<String, String> {
        match self.take()? {
            Token::Word(w) if matches!(w.quote_style, None | Some('`')) => Ok(w.value.clone()),
            _ => Err("Expected a MySQL partition identifier".into()),
        }
    }
    fn number(&mut self) -> Result<u32, String> {
        match self.take()? {
            Token::Number(n, false) => n.parse().map_err(|_| "Invalid MySQL partition count".into()),
            _ => Err("Expected a positive MySQL partition count".into()),
        }
    }
    // Accept only integer arithmetic, column references and supported built-ins.
    // Re-render every token; never pass through a fragment from a draft.
    fn expr(&mut self, columns: &mut Vec<String>, depth: usize) -> Result<String, String> {
        if depth > 32 {
            return Err("MySQL partition expression is too deeply nested".into());
        }
        let mut sql = String::new();
        loop {
            if self.eat(Token::Minus) {
                sql.push('-');
            }
            if self.eat(Token::LParen) {
                sql.push_str(&format!("({})", self.expr(columns, depth + 1)?));
                self.require(Token::RParen)?;
            } else if let Some(Token::Number(_, false)) = self.0.first() {
                let Token::Number(n, _) = self.take()? else { return Err("Expected an integer".into()) };
                sql.push_str(&validate::integer(n)?.to_string());
            } else {
                let name = self.name()?;
                if self.eat(Token::LParen) {
                    let function = name.to_ascii_uppercase();
                    let arity = match function.as_str() {
                        "DATEDIFF" | "MOD" => 2,
                        "ABS" | "CEILING" | "DAY" | "DAYOFMONTH" | "DAYOFWEEK" | "DAYOFYEAR" | "FLOOR" | "HOUR"
                        | "MICROSECOND" | "MINUTE" | "MONTH" | "QUARTER" | "SECOND" | "TIME_TO_SEC" | "TO_DAYS"
                        | "TO_SECONDS" | "UNIX_TIMESTAMP" | "WEEKDAY" | "YEAR" | "YEARWEEK" | "EXTRACT" => 1,
                        _ => return Err("Unsupported MySQL partition function".into()),
                    };
                    sql.push_str(&function);
                    sql.push('(');
                    if function == "EXTRACT" {
                        let unit = self.name()?.to_ascii_uppercase();
                        if !matches!(
                            unit.as_str(),
                            "YEAR"
                                | "MONTH"
                                | "DAY"
                                | "HOUR"
                                | "MINUTE"
                                | "SECOND"
                                | "MICROSECOND"
                                | "QUARTER"
                                | "YEAR_MONTH"
                                | "DAY_HOUR"
                                | "DAY_MINUTE"
                                | "DAY_SECOND"
                                | "HOUR_MINUTE"
                                | "HOUR_SECOND"
                                | "MINUTE_SECOND"
                                | "DAY_MICROSECOND"
                                | "HOUR_MICROSECOND"
                                | "MINUTE_MICROSECOND"
                                | "SECOND_MICROSECOND"
                        ) {
                            return Err("Unsupported EXTRACT unit for MySQL partitioning".into());
                        }
                        self.need("FROM")?;
                        sql.push_str(&format!("{unit} FROM "));
                    }
                    sql.push_str(&self.expr(columns, depth + 1)?);
                    if arity == 2 || (function == "YEARWEEK" && self.0.first() == Some(&Token::Comma)) {
                        self.require(Token::Comma)?;
                        sql.push_str(", ");
                        sql.push_str(&self.expr(columns, depth + 1)?);
                    }
                    self.require(Token::RParen)?;
                    sql.push(')');
                } else {
                    sql.push_str(&id(&name)?);
                    columns.push(name);
                }
            }
            if self.eat(Token::Plus) {
                sql.push_str(" + ");
            } else if self.eat(Token::Minus) {
                sql.push_str(" - ");
            } else if self.eat(Token::Mul) {
                sql.push_str(" * ");
            } else if self.word("DIV") {
                sql.push_str(" DIV ");
            } else if self.eat(Token::Mod) || self.word("MOD") {
                sql.push_str(" % ");
            } else {
                break;
            }
        }
        Ok(sql)
    }
    fn strategy(&mut self) -> Result<Strategy, String> {
        let linear = self.word("LINEAR");
        let method = if self.word("KEY") {
            Method::Key
        } else if self.word("HASH") {
            Method::Hash
        } else if self.word("RANGE") {
            if self.word("COLUMNS") {
                Method::RangeColumns
            } else {
                Method::Range
            }
        } else if self.word("LIST") {
            if self.word("COLUMNS") {
                Method::ListColumns
            } else {
                Method::List
            }
        } else {
            return Err("Unknown MySQL partition method".into());
        };
        let algorithm = if self.word("ALGORITHM") {
            self.require(Token::Eq)?;
            Some(u8::try_from(self.number()?).map_err(|_| "Invalid KEY algorithm")?)
        } else {
            None
        };
        let mut result = Strategy { method, linear, algorithm, columns: vec![], expression: None };
        self.require(Token::LParen)?;
        if result.columns_only() {
            if self.0.first() != Some(&Token::RParen) {
                loop {
                    result.columns.push(self.name()?);
                    if !self.eat(Token::Comma) {
                        break;
                    }
                }
            }
        } else {
            result.expression = Some(self.expr(&mut Vec::new(), 0)?);
        }
        self.require(Token::RParen)?;
        Ok(result)
    }
    fn atom(&mut self) -> Result<Atom, String> {
        if self.word("MAXVALUE") {
            return Ok(Atom::MaxValue);
        }
        if self.word("NULL") {
            return Ok(Atom::Null);
        }
        if self.word("_binary") {
            return Err("BINARY/VARBINARY partition boundaries require byte literals and are read-only".into());
        }
        let negative = self.eat(Token::Minus);
        match self.take()? {
            Token::Number(v, false) => {
                let n = if negative { format!("-{v}") } else { v.clone() };
                Ok(Atom::Integer(validate::integer(&n)?.to_string()))
            }
            Token::SingleQuotedString(v) if !negative => Ok(Atom::Text(v.clone())),
            _ => Err("Unsupported MySQL partition literal".into()),
        }
    }
    fn atoms(&mut self) -> Result<Vec<Atom>, String> {
        let mut values = vec![self.atom()?];
        while self.eat(Token::Comma) {
            values.push(self.atom()?);
        }
        Ok(values)
    }
    fn tuple(&mut self) -> Result<Vec<Atom>, String> {
        self.require(Token::LParen)?;
        let values = self.atoms()?;
        self.require(Token::RParen)?;
        Ok(values)
    }
    fn members(&mut self) -> Result<Vec<Vec<Atom>>, String> {
        let mut values = Vec::new();
        loop {
            values.push(if self.0.first() == Some(&Token::LParen) { self.tuple()? } else { vec![self.atom()?] });
            if !self.eat(Token::Comma) {
                return Ok(values);
            }
        }
    }
    fn options(&mut self) -> Result<String, String> {
        let mut comment = None;
        loop {
            if self.word("ENGINE") {
                self.eat(Token::Eq);
                self.need("InnoDB")?;
            } else if self.word("COMMENT") && comment.is_none() {
                self.eat(Token::Eq);
                let Token::SingleQuotedString(value) = self.take()? else {
                    return Err("Invalid partition comment".into());
                };
                comment = Some(value.clone());
            } else {
                break;
            }
        }
        Ok(comment.unwrap_or_default())
    }
    fn item(&mut self, strategy: &Strategy) -> Result<Item, String> {
        self.need("PARTITION")?;
        let name = self.name()?;
        let mut values = vec![];
        if strategy.is_range() {
            self.need("VALUES")?;
            self.need("LESS")?;
            self.need("THAN")?;
            values.push(if self.word("MAXVALUE") { vec![Atom::MaxValue] } else { self.tuple()? });
        } else if !strategy.is_hash() {
            self.need("VALUES")?;
            self.need("IN")?;
            self.require(Token::LParen)?;
            values = self.members()?;
            self.require(Token::RParen)?;
        }
        let comment = self.options()?;
        let mut children = vec![];
        if self.eat(Token::LParen) {
            loop {
                self.need("SUBPARTITION")?;
                children.push(Subpartition { name: self.name()?, comment: self.options()? });
                if !self.eat(Token::Comma) {
                    break;
                }
            }
            self.require(Token::RParen)?;
        }
        Ok(Item { name, values, comment, children })
    }
    fn definition(&mut self) -> Result<Definition, String> {
        let strategy = self.strategy()?;
        let mut count = if self.word("PARTITIONS") { Some(self.number()?) } else { None };
        let subpartition = if self.word("SUBPARTITION") {
            self.need("BY")?;
            Some(self.strategy()?)
        } else {
            None
        };
        let mut subpartition_count = if self.word("SUBPARTITIONS") { Some(self.number()?) } else { None };
        let mut items = vec![];
        if self.eat(Token::LParen) {
            loop {
                items.push(self.item(&strategy)?);
                if !self.eat(Token::Comma) {
                    break;
                }
            }
            self.require(Token::RParen)?;
        }
        if !self.0.is_empty() {
            return Err("Unrecognized MySQL partition options; cannot safely rewrite".into());
        }
        if strategy.is_hash() && count.is_none() {
            count = Some(items.len().max(1) as u32);
        }
        if !strategy.is_hash() && count == Some(items.len() as u32) {
            count = None;
        }
        if subpartition.is_some() && subpartition_count.is_none() {
            subpartition_count = items.first().map(|i| i.children.len().max(1) as u32);
        }
        Ok(Definition { strategy, count, subpartition, subpartition_count, items })
    }
}

pub(super) fn expression(value: &str) -> Result<(String, Vec<String>), String> {
    if value.len() > 4096 || value.contains("/*") || value.contains("--") || value.contains('#') {
        return Err("Invalid MySQL partition expression".into());
    }
    let tokens = lex(value, true, false)?;
    let mut reader = Reader(&tokens);
    let mut columns = Vec::new();
    let sql = reader.expr(&mut columns, 0)?;
    if columns.is_empty() || !reader.0.is_empty() {
        return Err("Expected one complete MySQL partition expression referencing a column".into());
    }
    Ok((sql, columns))
}

fn extract(catalog: &PartitionCatalog, ddl: &str, server_ddl: bool) -> Result<Option<Definition>, String> {
    let mut tokens = lex(ddl, !no_backslash(catalog), server_ddl)?;
    if tokens.last() == Some(&Token::SemiColon) {
        tokens.pop();
    }
    let mut header = Reader(&tokens);
    header.need("CREATE")?;
    header.need("TABLE")?;
    let name = header.name()?;
    let table = if header.eat(Token::Period) {
        if name != catalog.database {
            return Err("Unexpected MySQL database".into());
        }
        header.name()?
    } else {
        name
    };
    if table != catalog.table || header.0.first() != Some(&Token::LParen) || tokens.contains(&Token::SemiColon) {
        return Err("Unexpected MySQL table target or additional statement".into());
    }
    let mut depth = 0usize;
    for (index, token) in header.0.iter().enumerate() {
        match token {
            Token::LParen => depth += 1,
            Token::RParen => depth = depth.checked_sub(1).ok_or("Invalid MySQL table definition")?,
            _ if depth == 0 && keyword(token, "PARTITION") => {
                let mut reader = Reader(&header.0[index + 1..]);
                reader.need("BY")?;
                return reader.definition().map(Some);
            }
            _ => {}
        }
    }
    if depth != 0 {
        return Err("Incomplete MySQL table definition".into());
    }
    Ok(None)
}

// A normal CREATE draft contains a few expression-valued fields. Check each
// independently: a comma or closing parenthesis must not add another clause
// that is invisible to the dependency check. Parse the same rendered fragments
// that the common CREATE builder uses, with the actual session's string rules.
pub(super) fn prepare_create(catalog: &PartitionCatalog, options: &mut TableStructureSqlOptions) -> Result<(), String> {
    let escapes = !no_backslash(catalog);
    let dialect = MySqlDialect {};
    let parser = |sql: &str| -> Result<Parser<'_>, String> {
        Ok(Parser::new(&dialect).with_recursion_limit(32).with_tokens(lex(sql, escapes, false)?))
    };
    let check_expr = |text: &str| -> Result<(), String> {
        let mut input = parser(text)?;
        if input.parse_expr().is_err() || input.peek_token().token != Token::EOF {
            return Err("Expected one complete expression in MySQL partitioned CREATE".into());
        }
        Ok(())
    };
    // The shared builder doubles apostrophes but deliberately has no session
    // context. Only escape values it treats as plain text, never SQL expressions.
    let escape_text = |value: &mut String| {
        if escapes && value.contains('\\') {
            *value = value.replace('\\', "\\\\");
        }
    };
    if let Some(comment) = &mut options.table_comment {
        escape_text(comment);
    }
    for index in &mut options.indexes {
        escape_text(&mut index.comment);
    }
    for column in options.columns.iter_mut().filter(|c| !c.marked_for_drop) {
        let ty = column_data_type(StructureDialect::Mysql, column, options.database_type);
        let mut input = parser(&ty)?;
        if input.parse_data_type().is_err() || input.peek_token().token != Token::EOF {
            return Err("Expected one complete column type in MySQL partitioned CREATE".into());
        }
        escape_text(&mut column.comment);
        if let Some(generated) = mysql_generated_clause(column) {
            let expr = generated
                .strip_prefix("GENERATED ALWAYS AS (")
                .and_then(|s| s.strip_suffix(") VIRTUAL").or_else(|| s.strip_suffix(") STORED")))
                .ok_or("Unsupported MySQL generated column definition")?;
            check_expr(expr)?;
            continue;
        }
        let default = normalize_default(Some(&column.default_value));
        if !default.is_empty() {
            let render = |v: &str| format_default_for_sql(StructureDialect::Mysql, &column.data_type, v);
            if render(&default) == quote_string(&default) {
                escape_text(&mut column.default_value);
            }
            let sql = render(&normalize_default(Some(&column.default_value)));
            if !mysql_temporal_default_carries_on_update(&sql) {
                check_expr(&sql)?;
            }
        }
    }
    Ok(())
}

pub(super) fn canonical(expected: &Definition) -> Result<Definition, String> {
    let mut normalized = expected.clone();
    for key in std::iter::once(&mut normalized.strategy).chain(&mut normalized.subpartition) {
        if !key.columns_only() {
            key.expression = Some(key.key()?.0);
        }
    }
    Ok(normalized)
}

pub(super) fn verify_create(catalog: &PartitionCatalog, ddl: &str, expected: &Definition) -> Result<(), String> {
    let actual = extract(catalog, ddl, false)?.ok_or("CREATE lost its partition definition")?;
    if actual != canonical(expected)? {
        return Err("MySQL partition definition did not round-trip".into());
    }
    Ok(())
}

// MySQL 8 stores an unparenthesized column list in PARTITION_EXPRESSION.
// SHOW CREATE may quote the same identifiers differently (sql_partition.cc).
fn key_matches(strategy: &Strategy, raw: Option<&str>) -> Result<bool, String> {
    let raw = raw.unwrap_or_default();
    if !strategy.columns_only() {
        return Ok(expression(raw)?.0 == strategy.key()?.0);
    }
    let tokens = lex(raw, false, false)?;
    let mut reader = Reader(&tokens);
    for (i, column) in strategy.columns.iter().enumerate() {
        if i != 0 {
            reader.require(Token::Comma)?;
        }
        if reader.name()? != *column {
            return Ok(false);
        }
    }
    Ok(reader.0.is_empty())
}

// dd_table.cc writes the RANGE tuple without its outer parentheses and
// parenthesizes only multi-column LIST members. Decode for comparison only.
fn values_match(strategy: &Strategy, item: &Item, raw: Option<&str>, escapes: bool) -> Result<bool, String> {
    if strategy.is_hash() {
        return Ok(raw.is_none());
    }
    let tokens = lex(raw.ok_or("Missing MySQL partition boundary")?, escapes, false)?;
    let mut reader = Reader(&tokens);
    let values = if strategy.is_range() { vec![reader.atoms()?] } else { reader.members()? };
    Ok(reader.0.is_empty() && values == item.values)
}

fn mysql_8(catalog: &PartitionCatalog) -> bool {
    // A stock-looking protocol version alone does not identify the product.
    let version = catalog.server_version.split(['-', '+']).next().unwrap_or_default();
    let mut numbers = version.split('.').map(|part| part.parse::<u16>().ok());
    let product = format!("{} {}", catalog.server_version, catalog.server_comment).to_ascii_lowercase();
    matches!(
        (numbers.next(), numbers.next(), numbers.next(), numbers.next()),
        (Some(Some(8)), Some(Some(_)), Some(Some(_)), None)
    ) && !catalog.server_comment.trim().is_empty()
        && ![
            "mariadb",
            "percona",
            "tidb",
            "tdsql",
            "oceanbase",
            "mycat",
            "shardingsphere",
            "proxysql",
            "goldendb",
            "polardb",
            "ndbcluster",
            "mysql cluster",
            "doris",
            "starrocks",
            "dolt",
        ]
        .iter()
        .any(|marker| product.contains(marker))
}

pub(super) fn existing(catalog: &PartitionCatalog) -> Result<Option<Definition>, String> {
    if catalog.server_uuid.trim().is_empty()
        || !mysql_8(catalog)
        || !matches!(catalog.character_set.as_str(), "utf8" | "utf8mb3" | "utf8mb4")
    {
        return Err("Partition editing requires a supported native MySQL 8 session".into());
    }
    let Some(ddl) = catalog.create_table.as_deref() else {
        return if catalog.layout.is_none() { Ok(None) } else { Err("Missing MySQL table definition".into()) };
    };
    if !catalog.engine.eq_ignore_ascii_case("InnoDB") {
        return Err("MySQL partition editing requires InnoDB".into());
    }
    let parsed = extract(catalog, ddl, true)?;
    let mismatch = "MySQL partition metadata does not match the table definition; refresh before editing";
    match (&parsed, &catalog.layout) {
        (None, None) => {}
        (Some(def), Some(layout)) => {
            validate::definition(def, &catalog.dependencies)?;
            if layout.method != def.strategy.label()
                || !key_matches(&def.strategy, layout.expression.as_deref())?
                || layout.submethod.as_deref() != def.subpartition.as_ref().map(Strategy::label)
                || !match &def.subpartition {
                    Some(sub) => key_matches(sub, layout.subexpression.as_deref())?,
                    None => layout.subexpression.is_none(),
                }
                || layout.entries.len() != def.count.map_or(def.items.len(), |n| n as usize)
            {
                return Err(mismatch.into());
            }
            for (index, actual) in layout.entries.iter().enumerate() {
                if actual.children.len() != def.subpartition_count.unwrap_or(0) as usize {
                    return Err(mismatch.into());
                }
                let Some(item) = def.items.get(index) else {
                    // Implicit HASH/KEY names are assigned by MySQL, not by the editor.
                    if !def.strategy.is_hash() || actual.description.is_some() || !actual.parent.comment.is_empty() {
                        return Err(mismatch.into());
                    }
                    continue;
                };
                // With subpartitions I_S exposes the child's comment, not the parent's.
                if item.name != actual.parent.name
                    || (actual.children.is_empty() && item.comment != actual.parent.comment)
                    || !values_match(&def.strategy, item, actual.description.as_deref(), !no_backslash(catalog))?
                    || item
                        .children
                        .iter()
                        .zip(&actual.children)
                        .any(|(a, b)| a.name != b.name || a.comment != b.comment)
                    // With implicit SUBPARTITIONS MySQL copies the parent comment
                    // to every generated leaf. A different comment is not lossless.
                    || (item.children.is_empty() && actual.children.iter().any(|child| child.comment != item.comment))
                {
                    return Err(mismatch.into());
                }
            }
        }
        _ => return Err(mismatch.into()),
    }
    Ok(parsed)
}

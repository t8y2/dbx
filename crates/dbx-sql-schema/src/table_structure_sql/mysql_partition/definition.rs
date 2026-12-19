use super::super::util::quote_string;
use super::{id, parse, validate, Atom, Definition, Item, Method, PartitionCatalog, PartitionDependencies, Strategy};

impl Strategy {
    pub(super) fn is_hash(&self) -> bool {
        matches!(self.method, Method::Hash | Method::Key)
    }
    pub(super) fn is_range(&self) -> bool {
        matches!(self.method, Method::Range | Method::RangeColumns)
    }
    pub(super) fn columns_only(&self) -> bool {
        matches!(self.method, Method::Key | Method::RangeColumns | Method::ListColumns)
    }
    pub(super) fn label(&self) -> &'static str {
        match self.method {
            Method::Range => "RANGE",
            Method::List => "LIST",
            Method::RangeColumns => "RANGE COLUMNS",
            Method::ListColumns => "LIST COLUMNS",
            Method::Hash if self.linear => "LINEAR HASH",
            Method::Key if self.linear => "LINEAR KEY",
            Method::Hash => "HASH",
            Method::Key => "KEY",
        }
    }
    pub(super) fn key(&self) -> Result<(String, Vec<String>), String> {
        if self.linear && !self.is_hash()
            || self.algorithm.is_some_and(|n| self.method != Method::Key || !matches!(n, 1 | 2))
        {
            return Err("Invalid LINEAR or KEY algorithm setting".into());
        }
        if self.columns_only() {
            if self.expression.is_some() || (self.columns.is_empty() && self.method != Method::Key) {
                return Err("This partition method requires a column list".into());
            }
            let columns = self.columns.iter().map(|s| id(s)).collect::<Result<Vec<_>, _>>()?;
            return Ok((columns.join(", "), self.columns.clone()));
        }
        if !self.columns.is_empty() {
            return Err("Use an expression for this partition method".into());
        }
        parse::expression(self.expression.as_deref().ok_or("Missing MySQL partition expression")?)
    }
    fn render(&self) -> Result<String, String> {
        let algorithm = self.algorithm.map(|n| format!(" ALGORITHM = {n}")).unwrap_or_default();
        Ok(format!("{}{algorithm} ({})", self.label(), self.key()?.0))
    }
}

pub(super) fn no_backslash(catalog: &PartitionCatalog) -> bool {
    catalog.sql_mode.split(',').any(|s| s.eq_ignore_ascii_case("NO_BACKSLASH_ESCAPES"))
}

fn text(catalog: &PartitionCatalog, value: &str) -> Result<String, String> {
    if value.contains('\0') {
        return Err("NUL is not supported in MySQL partition literals".into());
    }
    Ok(if no_backslash(catalog) { quote_string(value) } else { quote_string(&value.replace('\\', "\\\\")) })
}

fn tuple(catalog: &PartitionCatalog, values: &[Atom]) -> Result<String, String> {
    values
        .iter()
        .map(|atom| match atom {
            Atom::Integer(v) => Ok(validate::integer(v)?.to_string()),
            Atom::Text(v) => text(catalog, v),
            Atom::MaxValue => Ok("MAXVALUE".into()),
            Atom::Null => Ok("NULL".into()),
        })
        .collect::<Result<Vec<_>, _>>()
        .map(|v| v.join(", "))
}

fn comment(catalog: &PartitionCatalog, comment: &str) -> Result<String, String> {
    if comment.is_empty() {
        return Ok(String::new());
    }
    if comment.chars().count() > 1024 {
        return Err("MySQL partition comment exceeds 1024 characters".into());
    }
    Ok(format!(" COMMENT = {}", text(catalog, comment)?))
}

pub(super) fn items(catalog: &PartitionCatalog, strategy: &Strategy, parts: &[Item]) -> Result<String, String> {
    let mut clauses = Vec::new();
    for item in parts {
        let mut clause = format!("PARTITION {}", id(&item.name)?);
        if strategy.is_range() {
            let [bound] = item.values.as_slice() else { return Err("RANGE requires exactly one upper bound".into()) };
            clause.push_str(&format!(" VALUES LESS THAN ({})", tuple(catalog, bound)?));
        } else if !strategy.is_hash() {
            let mut values = Vec::new();
            for entry in &item.values {
                let sql = tuple(catalog, entry)?;
                values.push(if entry.len() > 1 { format!("({sql})") } else { sql });
            }
            clause.push_str(&format!(" VALUES IN ({})", values.join(", ")));
        }
        // SHOW CREATE omits parent comments for explicitly named leaves.
        // Refuse the lossy combination instead of claiming it was saved.
        if !item.children.is_empty() && !item.comment.is_empty() {
            return Err(
                "Use subpartition comments instead of a parent comment with explicit MySQL subpartitions".into()
            );
        }
        clause.push_str(&comment(catalog, &item.comment)?);
        if !item.children.is_empty() {
            let children = item
                .children
                .iter()
                .map(|c| Ok(format!("SUBPARTITION {}{}", id(&c.name)?, comment(catalog, &c.comment)?)))
                .collect::<Result<Vec<_>, String>>()?;
            clause.push_str(&format!(" ({})", children.join(", ")));
        }
        clauses.push(clause);
    }
    Ok(clauses.join(",\n  "))
}

pub(super) fn render(
    catalog: &PartitionCatalog,
    deps: &PartitionDependencies,
    def: &Definition,
) -> Result<String, String> {
    validate::definition(def, deps)?;
    let mut sql = format!("PARTITION BY {}", def.strategy.render()?);
    if let Some(n) = def.count {
        sql.push_str(&format!(" PARTITIONS {n}"));
    }
    if let (Some(sub), Some(n)) = (&def.subpartition, def.subpartition_count) {
        sql.push_str(&format!(" SUBPARTITION BY {} SUBPARTITIONS {n}", sub.render()?));
    }
    if !def.items.is_empty() {
        sql.push_str(&format!(" (\n  {}\n)", items(catalog, &def.strategy, &def.items)?));
    }
    Ok(sql)
}

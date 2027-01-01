//! Removes the name of its own database from the DDL of a MySQL view, so that an export can be
//! restored into a database with another name.
//!
//! `SHOW CREATE VIEW` writes every table with its database. Without that name two relations can
//! end up with the same one, and the view would silently read other rows. Such a table gets an
//! alias, and a common table expression that would hide it gets another name.

use std::collections::HashMap;

/// What is expected at one depth of parentheses.
#[derive(Clone, Copy, PartialEq)]
enum Clause {
    Other,
    With,
    Select,
    /// After `FROM`; `true` where a table is expected next.
    Tables(bool),
}

enum Role {
    /// Anything that keeps its name unless it has three parts, such as `alias`.`column`.
    Reference,
    /// The view itself, a function or a sequence.
    Object,
    /// A table, and where an alias can be added when it has none.
    Table(Option<usize>),
    CteDefinition,
    /// An alias in a `FROM` clause.
    Alias,
}

struct Name<'a> {
    start: usize,
    end: usize,
    parts: Vec<&'a str>,
    role: Role,
}

/// End of the quoted run that starts at `start`; a doubled quote belongs to it.
fn quoted_end(bytes: &[u8], start: usize) -> usize {
    let quote = bytes[start];
    let mut at = start + 1;
    while at < bytes.len() {
        if bytes[at] == b'\\' && quote == b'\'' {
            at += 2;
        } else if bytes[at] != quote {
            at += 1;
        } else if bytes.get(at + 1) == Some(&quote) {
            at += 2;
        } else {
            return at + 1;
        }
    }
    bytes.len()
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$') || !byte.is_ascii()
}

fn skip_spaces(bytes: &[u8], mut at: usize) -> usize {
    while bytes.get(at).is_some_and(u8::is_ascii_whitespace) {
        at += 1;
    }
    at
}

fn word_at(ddl: &str, at: usize) -> &str {
    let length = ddl.as_bytes()[at..].iter().take_while(|byte| is_word(**byte)).count();
    &ddl[at..at + length]
}

/// Where an alias of the table that ends at `end` belongs, or `None` when it has one.
fn missing_alias(ddl: &str, end: usize) -> Option<usize> {
    let bytes = ddl.as_bytes();
    let mut end = end;
    let mut next = skip_spaces(bytes, end);
    if word_at(ddl, next).eq_ignore_ascii_case("partition") {
        end = ddl[next..].find(')').map_or(end, |close| next + close + 1);
        next = skip_spaces(bytes, end);
    }
    let aliased = matches!(bytes.get(next), Some(b'`' | b'"')) || word_at(ddl, next).eq_ignore_ascii_case("as");
    (!aliased).then_some(end)
}

fn names(ddl: &str) -> Vec<Name<'_>> {
    let bytes = ddl.as_bytes();
    let is = |word: &str, list: &[&str]| list.iter().any(|item| word.eq_ignore_ascii_case(item));
    let mut names = Vec::new();
    let mut clauses = vec![Clause::Other];
    // The word before the current position, or "," or "" for anything else, and the one before "(".
    let mut before = "";
    let mut called = "";
    let mut at = 0;
    while at < bytes.len() {
        let clause = clauses.last_mut().expect("the outermost clause is never removed");
        match bytes[at] {
            quote @ (b'`' | b'"') => {
                let start = at;
                let mut parts = Vec::new();
                loop {
                    let end = quoted_end(bytes, at);
                    parts.push(&ddl[at..end]);
                    at = end;
                    if bytes.get(at) != Some(&b'.') || bytes.get(at + 1) != Some(&quote) {
                        break;
                    }
                    at += 1;
                }
                let role = match *clause {
                    _ if bytes.get(at) == Some(&b'(') || is(before, &["view"]) => Role::Object,
                    _ if before.is_empty() && is(called, &["nextval", "lastval", "setval"]) => Role::Object,
                    Clause::With if parts.len() == 1 && is(before, &["with", "recursive", ","]) => Role::CteDefinition,
                    Clause::Tables(true) => Role::Table(missing_alias(ddl, at)),
                    Clause::Tables(false) if parts.len() == 1 => Role::Alias,
                    _ => Role::Reference,
                };
                if let Clause::Tables(expected) = clause {
                    *expected = false;
                }
                names.push(Name { start, end: at, parts, role });
                (before, called) = ("", "");
            }
            b'\'' => {
                at = quoted_end(bytes, at);
                (before, called) = ("", "");
            }
            b'(' => {
                let inner = if *clause == Clause::Tables(true) { *clause } else { Clause::Other };
                if let Clause::Tables(expected) = clause {
                    *expected = false;
                }
                clauses.push(inner);
                called = before;
                before = "";
                at += 1;
            }
            b')' => {
                if clauses.len() > 1 {
                    clauses.pop();
                }
                (before, called) = ("", "");
                at += 1;
            }
            b',' => {
                if let Clause::Tables(expected) = clause {
                    *expected = true;
                }
                (before, called) = (",", "");
                at += 1;
            }
            byte if is_word(byte) => {
                let word = word_at(ddl, at);
                // MariaDB writes the name of a common table expression without quotes.
                if *clause == Clause::With && is(before, &["with", "recursive", ","]) {
                    let next = skip_spaces(bytes, at + word.len());
                    if bytes.get(next) == Some(&b'(') || is(word_at(ddl, next), &["as"]) {
                        let end = at + word.len();
                        names.push(Name { start: at, end, parts: vec![word], role: Role::CteDefinition });
                    }
                }
                *clause = match *clause {
                    _ if is(word, &["select"]) => Clause::Select,
                    _ if is(word, &["with"]) => Clause::With,
                    Clause::Select if is(word, &["from"]) => Clause::Tables(true),
                    Clause::Tables(_) if is(word, &["join", "straight_join"]) => Clause::Tables(true),
                    Clause::Tables(expected) if is(word, &["lateral"]) => Clause::Tables(expected),
                    Clause::Tables(_)
                        if is(
                            word,
                            &["where", "group", "having", "order", "limit", "window", "union", "except", "intersect"],
                        ) =>
                    {
                        Clause::Other
                    }
                    Clause::Tables(_) => Clause::Tables(false),
                    other => other,
                };
                before = word;
                called = "";
                at += word.len();
            }
            byte => {
                if !byte.is_ascii_whitespace() {
                    (before, called) = ("", "");
                }
                at += 1;
            }
        }
    }
    names
}

/// `name` without quotes, as names are compared.
fn plain(name: &str) -> String {
    name.trim_matches(['`', '"']).to_lowercase()
}

/// `name` with a suffix that no name in `taken` has. Common table expressions allow 64 characters.
fn unused_name(name: &str, taken: &[String]) -> String {
    let quote = &name[..1];
    let mut base: String = name[1..name.len() - 1].chars().take(40).collect();
    // Half of a doubled quote may be left at the end.
    base.truncate(base.trim_end_matches(quote).len());
    (1..)
        .map(|number| format!("{quote}{base}_{number}{quote}"))
        .find(|candidate| !taken.contains(&plain(candidate)))
        .expect("one of the numbers is not taken")
}

/// `ddl` as `SHOW CREATE VIEW` returns it, without the name of its own `database`.
/// Names of other databases, aliases and text stay as they are.
pub(super) fn unqualify_mysql_view_ddl(ddl: &str, database: &str) -> String {
    let own = [format!("`{}`", database.replace('`', "``")), format!("\"{}\"", database.replace('"', "\"\""))];
    let names = names(ddl);
    let is_own = |name: &Name| name.parts.len() > 1 && own.iter().any(|own| own == name.parts[0]);

    let mut taken: Vec<String> = names.iter().flat_map(|name| &name.parts).map(|part| plain(part)).collect();
    let mut aliases: HashMap<&str, String> = HashMap::new();
    let mut expressions: HashMap<String, String> = HashMap::new();
    for table in names.iter().filter(|name| matches!(name.role, Role::Table(_)) && is_own(name)) {
        let name = table.parts[1];
        for other in &names {
            let last = other.parts[other.parts.len() - 1];
            if plain(last) != plain(name) {
                continue;
            }
            let collides = match other.role {
                Role::CteDefinition => {
                    if !expressions.contains_key(&plain(name)) {
                        let renamed = unused_name(name, &taken);
                        taken.push(plain(&renamed));
                        expressions.insert(plain(name), renamed);
                    }
                    true
                }
                Role::Alias => true,
                Role::Table(alias) => alias.is_some() && !is_own(other),
                Role::Object | Role::Reference => false,
            };
            if collides && !aliases.contains_key(name) {
                let alias = unused_name(name, &taken);
                taken.push(plain(&alias));
                aliases.insert(name, alias);
            }
        }
    }

    let mut out = String::with_capacity(ddl.len());
    let mut at = 0;
    for name in &names {
        // The names of partitions were written with their table.
        if name.start < at {
            continue;
        }
        out.push_str(&ddl[at..name.start]);
        at = name.end;
        let unqualified = &ddl[name.start + name.parts[0].len() + usize::from(name.parts.len() > 1)..name.end];
        match name.role {
            Role::Table(alias) if is_own(name) => {
                out.push_str(unqualified);
                if let (Some(place), Some(new)) = (alias, aliases.get(name.parts[1])) {
                    out.push_str(&ddl[at..place]);
                    out.push(' ');
                    out.push_str(new);
                    at = place;
                }
            }
            Role::Table(alias) if name.parts.len() == 1 && expressions.contains_key(&plain(name.parts[0])) => {
                out.push_str(&expressions[&plain(name.parts[0])]);
                if alias.is_some() {
                    out.push(' ');
                    out.push_str(name.parts[0]);
                }
            }
            Role::CteDefinition if expressions.contains_key(&plain(name.parts[0])) => {
                out.push_str(&expressions[&plain(name.parts[0])]);
            }
            Role::Object if is_own(name) => out.push_str(unqualified),
            Role::Reference if is_own(name) && name.parts.len() > 2 => match aliases.get(name.parts[1]) {
                Some(alias) => {
                    out.push_str(alias);
                    out.push('.');
                    out.push_str(name.parts[2]);
                }
                None => out.push_str(unqualified),
            },
            _ => out.push_str(&ddl[name.start..name.end]),
        }
    }
    out.push_str(&ddl[at..]);
    out
}

#[cfg(test)]
mod tests {
    use super::unqualify_mysql_view_ddl;

    #[test]
    fn a_view_loses_only_the_name_of_its_own_database() {
        let cases = [
            (
                "CREATE VIEW `shop`.`v` AS select `shop`.`t`.`id` AS `id` from `shop`.`t` where `shop`.`t`.`w` <> ''",
                "CREATE VIEW `v` AS select `t`.`id` AS `id` from `t` where `t`.`w` <> ''",
            ),
            (
                "CREATE VIEW `shop`.`v` AS select `a`.`id` AS `id` from (`shop`.`t` `a` join `crm`.`t` `b` on((`a`.`id` = `b`.`id`)))",
                "CREATE VIEW `v` AS select `a`.`id` AS `id` from (`t` `a` join `crm`.`t` `b` on((`a`.`id` = `b`.`id`)))",
            ),
            // A table named like the database, a literal, and a function of the database.
            (
                "CREATE VIEW `shop`.`v` AS select `shop`.`id` AS `id`,'`shop`.`t` it''s \\\' `shop`.' AS `x` from `shop`.`shop`",
                "CREATE VIEW `v` AS select `shop`.`id` AS `id`,'`shop`.`t` it''s \\\' `shop`.' AS `x` from `shop`",
            ),
            (
                "CREATE VIEW `shop`.`v` AS select `shop`.`f`(1) AS `é`,nextval(`shop`.`s`) AS `n` from `shop`.`t``1`",
                "CREATE VIEW `v` AS select `f`(1) AS `é`,nextval(`s`) AS `n` from `t``1`",
            ),
            // `ANSI_QUOTES`
            (
                r#"CREATE VIEW "shop"."v" AS select "shop"."t"."id" AS "id",'"shop"."t"' AS "x" from "shop"."t""#,
                r#"CREATE VIEW "v" AS select "t"."id" AS "id",'"shop"."t"' AS "x" from "t""#,
            ),
            // `FROM` in an expression, where `shop` is an alias.
            (
                "CREATE VIEW `shop`.`v` AS select extract(year from `shop`.`at`) AS `y`,trim(leading 'x' from `shop`.`w`) AS `w` from (`shop`.`orders` `shop` join `shop`.`t` on((`shop`.`t`.`at` = `shop`.`at`)))",
                "CREATE VIEW `v` AS select extract(year from `shop`.`at`) AS `y`,trim(leading 'x' from `shop`.`w`) AS `w` from (`orders` `shop` join `t` on((`t`.`at` = `shop`.`at`)))",
            ),
            // A column with the name of its table needs no alias.
            (
                "CREATE VIEW `shop`.`v` AS select `shop`.`t`.`t` AS `t` from `shop`.`t` order by `t`",
                "CREATE VIEW `v` AS select `t`.`t` AS `t` from `t` order by `t`",
            ),
        ];
        for (source, expected) in cases {
            assert_eq!(unqualify_mysql_view_ddl(source, "shop"), expected);
            assert_eq!(unqualify_mysql_view_ddl(expected, "shop"), expected, "already unqualified");
        }
        assert_eq!(unqualify_mysql_view_ddl("select 1 from `a``b`.`t`", "a`b"), "select 1 from `t`");
    }

    #[test]
    fn a_name_that_told_two_tables_apart_becomes_an_alias() {
        let cases = [
            // A subquery reads a table with the same name in another database.
            (
                "CREATE VIEW `src`.`v` AS select `src`.`t`.`id` AS `id` from `src`.`t` where exists(select 1 from `crm`.`t` where (`crm`.`t`.`id` = `src`.`t`.`id`))",
                "CREATE VIEW `v` AS select `t_1`.`id` AS `id` from `t` `t_1` where exists(select 1 from `crm`.`t` where (`crm`.`t`.`id` = `t_1`.`id`))",
            ),
            // Another table has the alias, and the first new name is taken.
            (
                "select `src`.`t`.`id` AS `T_1` from (`src`.`t` PARTITION (`p0`) join `src`.`u` `t` on((`t`.`id` = `src`.`t`.`id`)))",
                "select `t_2`.`id` AS `T_1` from (`t` PARTITION (`p0`) `t_2` join `u` `t` on((`t`.`id` = `t_2`.`id`)))",
            ),
            // So has a derived table.
            (
                "select `src`.`t`.`id` AS `id` from (`src`.`t` join (select 1 AS `id`) `t` on((`t`.`id` = `src`.`t`.`id`)))",
                "select `t_1`.`id` AS `id` from (`t` `t_1` join (select 1 AS `id`) `t` on((`t`.`id` = `t_1`.`id`)))",
            ),
            // A common table expression would hide the table.
            (
                "with `t` as (select `src`.`t`.`id` AS `id` from `src`.`t` where (`src`.`t`.`id` > 1)) select `src`.`t`.`id` AS `id` from (`src`.`t` left join `t` on((`t`.`id` = `src`.`t`.`id`)))",
                "with `t_1` as (select `t_2`.`id` AS `id` from `t` `t_2` where (`t_2`.`id` > 1)) select `t_2`.`id` AS `id` from (`t` `t_2` left join `t_1` `t` on((`t`.`id` = `t_2`.`id`)))",
            ),
            (
                "with recursive `u` as (select 1 AS `n`), `t` (`n`) as (select 1 union all select (`t`.`n` + 1) from `t`) select `a`.`id` AS `id` from (`src`.`t` `a` join `t` `b`)",
                "with recursive `u` as (select 1 AS `n`), `t_1` (`n`) as (select 1 union all select (`t`.`n` + 1) from `t_1` `t`) select `a`.`id` AS `id` from (`t` `a` join `t_1` `b`)",
            ),
            // MariaDB
            (
                "with t as (select `src`.`t`.`id` AS `id` from `src`.`t` where `src`.`t`.`id` > 1)select `s`.`id` AS `id`,`t`.`id` AS `n` from (`src`.`t` `s` left join `t` on(`t`.`id` = `s`.`id`)) with local check option",
                "with `t_1` as (select `t_2`.`id` AS `id` from `t` `t_2` where `t_2`.`id` > 1)select `s`.`id` AS `id`,`t`.`id` AS `n` from (`t` `s` left join `t_1` `t` on(`t`.`id` = `s`.`id`)) with local check option",
            ),
        ];
        for (source, expected) in cases {
            assert_eq!(unqualify_mysql_view_ddl(source, "src"), expected);
        }
    }
}

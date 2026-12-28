//! Read declaration defaults without parsing or evaluating routine bodies.
use crate::object_source_sql::RoutineSourceLocator;
use sqlparser::dialect::OracleDialect;
use sqlparser::tokenizer::{Location, Token, TokenWithSpan, Tokenizer};

#[derive(Debug)]
pub struct Parameter {
    pub name: String,
    pub mode: String,
    pub data_type: String,
    pub quoted_type: bool,
    pub expression: Option<String>,
}

/// Compare built-in declaration spellings with dictionary type names; named aliases remain unresolved.
pub fn builtin_type_matches(declared: &str, actual: &str) -> Option<bool> {
    let base = declared.split('(').next().unwrap_or("").trim();
    let ref_cursor = matches!(declared, "SYS_REFCURSOR" | "SYS . SYS_REFCURSOR" | "SYS . STANDARD . SYS_REFCURSOR");
    if declared == actual
        || declared == "BOOLEAN" && actual == "PL/SQL BOOLEAN"
        || matches!(actual, "NUMBER" | "VARCHAR2" | "CHAR" | "NCHAR" | "NVARCHAR2" | "RAW") && base == actual
        || ref_cursor && actual == "REF CURSOR"
    {
        return Some(true);
    }
    if ref_cursor
        || matches!(
            base,
            "NUMBER"
                | "VARCHAR2"
                | "CHAR"
                | "NCHAR"
                | "NVARCHAR2"
                | "RAW"
                | "BOOLEAN"
                | "DATE"
                | "TIMESTAMP"
                | "CLOB"
                | "NCLOB"
                | "BLOB"
                | "BINARY_INTEGER"
                | "PLS_INTEGER"
                | "BINARY_FLOAT"
                | "BINARY_DOUBLE"
        )
    {
        return Some(false);
    }
    None
}

#[derive(Debug)]
pub struct Declaration {
    pub name: String,
    pub kind: String,
    pub parameters: Vec<Parameter>,
}

fn word(token: &TokenWithSpan) -> String {
    match &token.token {
        Token::Word(word) if word.quote_style.is_none() => word.value.to_uppercase(),
        Token::Word(word) => word.value.clone(),
        _ => token.token.to_string(),
    }
}

fn keyword(token: &TokenWithSpan, expected: &str) -> bool {
    matches!(&token.token, Token::Word(word) if word.quote_style.is_none() && word.value.eq_ignore_ascii_case(expected))
}

fn identifier(tokens: &[TokenWithSpan], index: &mut usize) -> Result<String, String> {
    let token =
        tokens.get(*index).filter(|token| matches!(token.token, Token::Word(_))).ok_or("Missing declaration name")?;
    *index += 1;
    Ok(word(token))
}

fn qualified_name(tokens: &[TokenWithSpan], index: &mut usize, owner: &str) -> Result<String, String> {
    let name = identifier(tokens, index)?;
    if tokens.get(*index).is_some_and(|token| token.token == Token::Period) {
        if name != owner {
            return Err("The declaration schema does not match the dictionary".into());
        }
        *index += 1;
        return identifier(tokens, index);
    }
    Ok(name)
}

fn parameter(
    source: &str,
    locator: &RoutineSourceLocator<'_>,
    tokens: &[TokenWithSpan],
    end_location: Location,
) -> Result<Parameter, String> {
    let Some(first) = tokens.first() else {
        return Err("Empty formal parameter declaration".into());
    };
    if !matches!(first.token, Token::Word(_)) {
        return Err("Unknown formal parameter name".into());
    }
    let mut start = 1;
    let mut mode = "IN".to_string();
    if tokens.get(start).is_some_and(|t| keyword(t, "IN")) {
        start += 1;
        if tokens.get(start).is_some_and(|t| keyword(t, "OUT")) {
            mode = "IN OUT".into();
            start += 1;
        }
    } else if tokens.get(start).is_some_and(|t| keyword(t, "OUT")) {
        mode = "OUT".into();
        start += 1;
    }
    if tokens.get(start).is_some_and(|t| keyword(t, "NOCOPY")) {
        start += 1;
    }
    let default = tokens.iter().position(|t| keyword(t, "DEFAULT") || t.token == Token::Assignment);
    let end = default.unwrap_or(tokens.len());
    if start >= end {
        return Err("Missing formal parameter type".into());
    }
    let data_type = tokens[start..end].iter().map(word).collect::<Vec<_>>().join(" ");
    let quoted_type =
        tokens[start..end].iter().any(|token| matches!(&token.token, Token::Word(word) if word.quote_style.is_some()));
    let expression = if let Some(index) = default {
        let remaining = &tokens[index + 1..];
        if remaining.is_empty() {
            return Err("Empty default expression".into());
        }
        let start = locator.offset(tokens[index].span.end).ok_or("Invalid default start")?;
        let end = locator.offset(end_location).ok_or("Invalid default end")?;
        Some(source.get(start..end).ok_or("Invalid default range")?.trim().to_string())
    } else {
        None
    };
    Ok(Parameter { name: word(first), mode, data_type, quoted_type, expression })
}

fn next_package_declaration(tokens: &[TokenWithSpan], mut index: usize, routine_tail: bool) -> Result<usize, String> {
    let mut depth = 0;
    while let Some(token) = tokens.get(index) {
        if depth == 0 && routine_tail && ["AS", "IS", "BEGIN"].into_iter().any(|word| keyword(token, word)) {
            return Err("Expected a public package declaration, not a body".into());
        }
        match token.token {
            Token::LParen => depth += 1,
            Token::RParen if depth > 0 => depth -= 1,
            Token::RParen => return Err("Unbalanced package declaration".into()),
            Token::SemiColon if depth == 0 => return Ok(index + 1),
            _ => {}
        }
        index += 1;
    }
    Err("Unterminated package declaration".into())
}

/// `package` selects the public specification, never a package body.
pub fn declarations(source: &str, owner: &str, container: &str, package: bool) -> Result<Vec<Declaration>, String> {
    let locator = RoutineSourceLocator::new(source);
    let mut tokens = Vec::new();
    let tokenized = Tokenizer::new(&OracleDialect {}, source).tokenize_with_location_into_buf(&mut tokens);
    let mut tokens: Vec<_> =
        tokens.into_iter().filter(|t| !matches!(t.token, Token::Whitespace(_) | Token::EOF)).collect();
    if tokens.is_empty() {
        return Err("Routine declaration source is not visible".into());
    }
    let mut depth = 0;
    let header_end = if package {
        None
    } else {
        tokens.iter().position(|token| {
            match token.token {
                Token::LParen => depth += 1,
                Token::RParen => depth -= 1,
                _ => {}
            }
            depth == 0
                && matches!(&token.token, Token::Word(value)
                if value.quote_style.is_none() && matches!(value.value.to_uppercase().as_str(), "AS" | "IS"))
        })
    };
    if let Some(end) = header_end {
        // The tokenizer preserves tokens preceding a lexical error. A body-only
        // syntax it does not support must not invalidate an already complete header.
        tokens.truncate(end);
    } else {
        tokenized.map_err(|error| error.to_string())?;
    }
    if tokens.iter().any(|t| {
        matches!(&t.token, Token::Word(value)
        if value.quote_style.is_none() && (value.value.starts_with('$') || value.value.eq_ignore_ascii_case("WRAPPED")))
            || matches!(&t.token, Token::Placeholder(value) if value.starts_with('$'))
            || matches!(t.token, Token::DollarQuotedString(_) | Token::Char('$'))
    }) {
        return Err("Wrapped or conditionally compiled declarations cannot be matched reliably".into());
    }
    let mut index = 0;
    if package {
        let position =
            tokens.iter().position(|t| keyword(t, "PACKAGE")).ok_or("Package specification is unavailable")?;
        if tokens.get(position + 1).is_some_and(|t| keyword(t, "BODY")) {
            return Err("Defaults require the package specification".into());
        }
        index = position + 1;
        if qualified_name(&tokens, &mut index, owner)? != container {
            return Err("The package name does not match the dictionary".into());
        }
        while index < tokens.len() && !keyword(&tokens[index], "AS") && !keyword(&tokens[index], "IS") {
            index += 1;
        }
        index += 1;
    }
    let mut result = Vec::new();
    while index < tokens.len() {
        let token = &tokens[index];
        if !keyword(token, "PROCEDURE") && !keyword(token, "FUNCTION") {
            if package {
                if keyword(token, "END") {
                    break;
                }
                index = next_package_declaration(&tokens, index, false)?;
            } else {
                index += 1;
            }
            continue;
        }
        let kind = word(token);
        index += 1;
        let name = if package {
            identifier(&tokens, &mut index)?
        } else {
            let name = qualified_name(&tokens, &mut index, owner)?;
            if name != container {
                return Err("The routine name does not match the dictionary".into());
            }
            name
        };
        let mut parameters = Vec::new();
        if tokens.get(index).is_some_and(|t| t.token == Token::LParen) {
            index += 1;
            let mut start = index;
            let mut depth = 0;
            loop {
                let token = tokens.get(index).ok_or("Unterminated formal parameter list")?;
                match token.token {
                    Token::LParen => depth += 1,
                    Token::RParen if depth > 0 => depth -= 1,
                    Token::RParen => {
                        if index > start {
                            parameters.push(parameter(source, &locator, &tokens[start..index], token.span.start)?);
                        }
                        index += 1;
                        break;
                    }
                    Token::Comma if depth == 0 => {
                        parameters.push(parameter(source, &locator, &tokens[start..index], token.span.start)?);
                        start = index + 1;
                    }
                    _ => {}
                }
                index += 1;
            }
        }
        result.push(Declaration { name, kind, parameters });
        if !package {
            break;
        }
        index = next_package_declaration(&tokens, index, true)?;
    }
    if result.is_empty() {
        return Err("No routine declarations found in visible source".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_cursor_spellings_match_without_resolving_named_types() {
        for name in ["SYS_REFCURSOR", "SYS . SYS_REFCURSOR", "SYS . STANDARD . SYS_REFCURSOR"] {
            assert_eq!(builtin_type_matches(name, "REF CURSOR"), Some(true));
            assert_eq!(builtin_type_matches(name, "NUMBER"), Some(false));
        }
        assert_eq!(builtin_type_matches("P . CUSTOM_CURSOR", "REF CURSOR"), None);
        assert_eq!(builtin_type_matches("R % TYPE", "REF CURSOR"), None);
        assert_eq!(builtin_type_matches("NUMBER ( 20 , 5 )", "NUMBER"), Some(true));
        assert_eq!(builtin_type_matches("BOOLEAN", "PL/SQL BOOLEAN"), Some(true));
    }

    #[test]
    fn reads_header_defaults_without_evaluating_or_parsing_body() {
        let source = r#"CREATE OR REPLACE PROCEDURE "过程"("值" NUMBER DEFAULT 5,
            b VARCHAR2 := q'[a,b('中')]', c DATE DEFAULT SYSDATE,
            d NUMBER DEFAULT /* keep */ f(1, g(2, 3)) /* end */, e NUMBER DEFAULT NULL,
            plain NUMBER) AS this body is deliberately not parsed;"#;
        let declarations = declarations(source, "S", "过程", false).unwrap();
        assert_eq!(declarations[0].name, "过程");
        let parameters = &declarations[0].parameters;
        assert_eq!(parameters[0].name, "值");
        assert_eq!(
            parameters.iter().map(|p| p.expression.as_deref()).collect::<Vec<_>>(),
            [
                Some("5"),
                Some("q'[a,b('中')]'"),
                Some("SYSDATE"),
                Some("/* keep */ f(1, g(2, 3)) /* end */"),
                Some("NULL"),
                None
            ]
        );
    }

    #[test]
    fn locates_defaults_in_multiline_unicode_packages() {
        let mut source = String::from("PACKAGE p AS\r\n");
        for index in 0..500 {
            source.push_str(&format!(
                "PROCEDURE x{index}(\"值\" VARCHAR2 DEFAULT '中,{index}',\r\n b NUMBER := {index});\r\n"
            ));
        }
        source.push_str("END;");
        let parsed = declarations(&source, "S", "P", true).unwrap();
        assert_eq!(parsed.len(), 500);
        assert_eq!(parsed[499].parameters[0].expression.as_deref(), Some("'中,499'"));
        assert_eq!(parsed[499].parameters[1].expression.as_deref(), Some("499"));
    }

    #[test]
    fn keeps_public_overloads_and_rejects_body_or_unknown_source() {
        let source = "PACKAGE p AS TYPE r IS RECORD (v NUMBER); PROCEDURE x(a NUMBER DEFAULT 5); PROCEDURE x(a VARCHAR2 DEFAULT 'five'); FUNCTION y RETURN NUMBER; END;";
        let parsed = declarations(source, "S", "P", true).unwrap();
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].parameters[0].data_type, "NUMBER");
        assert_eq!(parsed[1].parameters[0].expression.as_deref(), Some("'five'"));
        assert!(
            declarations("PACKAGE BODY p AS PROCEDURE x(a NUMBER) IS BEGIN NULL; END; END;", "S", "P", true).is_err()
        );
        for source in ["", "PROCEDURE x wrapped secret", "$IF flag $THEN PROCEDURE x(a NUMBER DEFAULT 1); $END"] {
            assert!(declarations(source, "S", "X", false).is_err());
        }
    }

    #[test]
    fn body_conditional_compilation_does_not_invalidate_the_declared_default() {
        let parsed = declarations(
            "PROCEDURE p(a NUMBER DEFAULT 5) AS BEGIN $IF $$flag $THEN NULL; $ELSE NULL; $END END;",
            "S",
            "P",
            false,
        )
        .unwrap();
        assert_eq!(parsed[0].parameters[0].expression.as_deref(), Some("5"));
        assert!(declarations(
            "PROCEDURE p(a NUMBER DEFAULT $IF $$flag $THEN 5 $ELSE 6 $END) AS BEGIN NULL; END;",
            "S",
            "P",
            false
        )
        .is_err());
    }

    #[test]
    fn source_container_must_match_the_dictionary() {
        assert!(declarations("PACKAGE other AS PROCEDURE x(a NUMBER DEFAULT 1); END;", "S", "P", true).is_err());
        assert!(declarations("PACKAGE other.p AS PROCEDURE x(a NUMBER DEFAULT 1); END;", "S", "P", true).is_err());
        assert!(declarations("PROCEDURE other.p(a NUMBER DEFAULT 1) AS BEGIN NULL; END;", "S", "P", false).is_err());
        assert!(declarations("PROCEDURE s.p(a NUMBER DEFAULT 1) AS BEGIN NULL; END;", "S", "P", false).is_ok());
    }
}

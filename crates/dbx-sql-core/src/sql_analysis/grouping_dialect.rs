use sqlparser::ast::{Expr, GranteesType, Statement};
use sqlparser::dialect::Dialect;
use sqlparser::keywords::Keyword;
use sqlparser::parser::{Parser, ParserError};

/// Enable GROUPING SETS, CUBE and ROLLUP without changing the underlying
/// dialect identity used by sqlparser's dialect_of! branches.
#[derive(Debug)]
pub(super) struct GroupingDialect<D>(pub(super) D);

// sqlparser 0.62's derive_dialect! reads src/dialect/mod.rs from the caller.
// Forward the hooks overridden by MsSqlDialect or MySqlDialect.
macro_rules! forward {
    ($($method:ident($($arg:ident: $ty:ty),*) -> $ret:ty;)+) => {
        $(fn $method(&self, $($arg: $ty),*) -> $ret {
            self.0.$method($($arg),*)
        })+
    };
}

impl<D: Dialect> Dialect for GroupingDialect<D> {
    fn dialect(&self) -> std::any::TypeId {
        self.0.dialect()
    }

    fn supports_group_by_expr(&self) -> bool {
        true
    }

    forward! {
        convert_type_before_value() -> bool;
        get_next_precedence(parser: &Parser) -> Option<Result<u8, ParserError>>;
        get_reserved_grantees_types() -> &[GranteesType];
        identifier_quote_style(identifier: &str) -> Option<char>;
        ignores_wildcard_escapes() -> bool;
        is_delimited_identifier_start(ch: char) -> bool;
        is_identifier_part(ch: char) -> bool;
        is_identifier_start(ch: char) -> bool;
        is_select_item_alias(explicit: bool, kw: &Keyword, parser: &mut Parser) -> bool;
        is_table_factor_alias(explicit: bool, kw: &Keyword, parser: &mut Parser) -> bool;
        parse_infix(parser: &mut Parser, expr: &Expr, precedence: u8) -> Option<Result<Expr, ParserError>>;
        parse_statement(parser: &mut Parser) -> Option<Result<Statement, ParserError>>;
        require_interval_qualifier() -> bool;
        requires_single_line_comment_whitespace() -> bool;
        supports_binary_kw_as_cast() -> bool;
        supports_bitwise_shift_operators() -> bool;
        supports_boolean_literals() -> bool;
        supports_comma_separated_set_assignments() -> bool;
        supports_comment_optimizer_hint() -> bool;
        supports_connect_by() -> bool;
        supports_constraint_keyword_without_name() -> bool;
        supports_create_table_select() -> bool;
        supports_cross_join_constraint() -> bool;
        supports_data_type_signed_suffix() -> bool;
        supports_dollar_as_money_prefix() -> bool;
        supports_double_ampersand_operator() -> bool;
        supports_end_transaction_modifier() -> bool;
        supports_eq_alias_assignment() -> bool;
        supports_insert_set() -> bool;
        supports_key_column_option() -> bool;
        supports_limit_comma() -> bool;
        supports_match_against() -> bool;
        supports_multiline_comment_hints() -> bool;
        supports_named_fn_args_with_colon_operator() -> bool;
        supports_named_fn_args_with_expr_name() -> bool;
        supports_named_fn_args_with_rarrow_operator() -> bool;
        supports_nested_comments() -> bool;
        supports_numeric_prefix() -> bool;
        supports_object_name_double_dot_notation() -> bool;
        supports_outer_join_operator() -> bool;
        supports_select_modifiers() -> bool;
        supports_set_names() -> bool;
        supports_set_stmt_without_operator() -> bool;
        supports_start_transaction_modifier() -> bool;
        supports_string_literal_backslash_escape() -> bool;
        supports_string_literal_concatenation() -> bool;
        supports_table_hints() -> bool;
        supports_table_versioning() -> bool;
        supports_try_convert() -> bool;
        supports_update_order_by() -> bool;
        supports_user_host_grantee() -> bool;
    }
}

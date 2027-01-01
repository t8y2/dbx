use std::time::Duration;

use dbx_core::db::postgres;

/// Types that DBX has no binary decoder for must read exactly as PostgreSQL prints them.
#[tokio::test]
#[ignore = "requires DBX_TEST_POSTGRES_URL pointing at a PostgreSQL 14+ database"]
async fn postgres_types_without_a_binary_decoder_read_as_server_text() {
    let url = std::env::var("DBX_TEST_POSTGRES_URL").expect("DBX_TEST_POSTGRES_URL");
    let pool = postgres::connect(&url, Duration::from_secs(5)).await.expect("connect postgres");

    for literal in [
        "'[1,10)'::int4range",
        "'empty'::int8range",
        "'[1.5,2.5]'::numrange",
        "'[2024-01-01 00:00,)'::tsrange",
        "'[2024-01-01 00:00+00,2024-02-01 00:00+00)'::tstzrange",
        "'{[1,3),[5,7)}'::int4multirange",
        "ARRAY['[1,10)'::int4range, NULL]",
        "ARRAY['[2024-01-01,2024-02-01)'::daterange]",
        "ARRAY['\\x00ff'::bytea]",
        "ARRAY['12.50'::money]",
        "ARRAY['(1,2)'::point]",
        "'a & b'::tsquery",
        "'((0,0),(1,1))'::box",
        "'{1,2,3}'::line",
        "'[(0,0),(1,1)]'::lseg",
        "'[(0,0),(1,1)]'::path",
        "'((0,0),(1,1),(1,0))'::polygon",
        "'<(0,0),2>'::circle",
        "'16/B374D848'::pg_lsn",
        "'123'::xid8",
        "'$.a[*]'::jsonpath",
        "'10:20:10,14,15'::pg_snapshot",
    ] {
        let result = postgres::execute_query(&pool, &format!("SELECT {literal}, ({literal})::text"))
            .await
            .unwrap_or_else(|error| panic!("{literal}: {error}"));
        assert_eq!(result.rows[0][0], result.rows[0][1], "{literal}");
    }
}

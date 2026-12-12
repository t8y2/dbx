package com.dbx.agent;

import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PostgresLikeAgentTest {
    @Test
    void metadataQueriesUsePgCatalogInsteadOfInformationSchema() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent();
        agent.connect(new ConnectParams());

        agent.listDatabases();
        agent.listSchemas();
        agent.listTables("app");
        agent.listObjects("app");
        agent.getObjectSource("app", "refresh_orders", "FUNCTION");
        agent.getColumns("app", "orders");
        agent.listCheckConstraintsForTest("app", "orders");
        agent.listIndexes("app", "orders");
        agent.listForeignKeys("app", "orders");
        agent.listTriggers("app", "orders");

        String sql = String.join("\n", MetadataSqlFake.statements);

        assertFalse(sql.contains("FROM information_schema"), sql);
        assertFalse(sql.contains("JOIN information_schema"), sql);
        assertTrue(sql.contains("pg_catalog.pg_database"), sql);
        assertTrue(sql.contains("pg_catalog.pg_namespace"), sql);
        assertTrue(sql.contains("pg_catalog.pg_class"), sql);
        assertTrue(sql.contains("pg_catalog.pg_proc"), sql);
        assertTrue(sql.contains("pg_catalog.pg_index"), sql);
        assertTrue(sql.contains("pg_catalog.pg_attribute"), sql);
        assertTrue(sql.contains("pg_catalog.pg_constraint"), sql);
        assertTrue(sql.contains("pg_catalog.pg_get_constraintdef"), sql);
        assertTrue(sql.contains("pg_catalog.pg_trigger"), sql);
        assertFalse(sql.contains("FROM pg_database"), sql);
        assertFalse(sql.contains("FROM pg_proc"), sql);
        assertFalse(sql.contains("FROM pg_index"), sql);
        assertFalse(sql.contains(" AS key "), sql);
        assertFalse(sql.contains(" key."), sql);
        assertTrue(sql.contains("JOIN LATERAL"), sql);
        assertFalse(agent.getProfile().mapsCatalogAttributeArraysInJava());
    }

    @Test
    void serialMetadataQueryRequiresAnOwnedSequenceAndExactNextvalDefault() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent();
        agent.connect(new ConnectParams());

        agent.getColumns("app", "orders");

        String sql = String.join("\n", MetadataSqlFake.statements);
        assertTrue(sql.contains("CASE WHEN a.atttypid IN (20, 21, 23)"), sql);
        assertTrue(sql.contains("sequence_dep.deptype = 'a'"), sql);
        assertTrue(sql.contains("serial_default_dep.objid = ad.oid"), sql);
        assertTrue(sql.contains("serial_default_dep.refobjid = sequence_dep.objid"), sql);
        assertTrue(sql.contains("serial_seq.relkind = 'S'"), sql);
        assertTrue(sql.contains("format('nextval(%L::regclass)', serial_seq.oid::regclass::text)"), sql);
        assertTrue(sql.contains("WHEN 21 THEN 'smallserial'"), sql);
        assertTrue(sql.contains("WHEN 23 THEN 'serial'"), sql);
        assertTrue(sql.contains("WHEN 20 THEN 'bigserial'"), sql);
    }

    @Test
    void readsSerialMarkersWithoutReclassifyingPlainOrIdentityLikeColumns() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(preparedConnection(
            resultSet(new String[]{"column_name"}, new Object[][]{}),
            resultSet(
                new String[]{
                    "column_name", "data_type", "is_nullable", "column_default", "column_extra",
                    "column_comment", "numeric_precision", "numeric_scale", "character_maximum_length"
                },
                new Object[][]{
                    {"small_id", "smallint", false, "nextval('small_id_seq'::regclass)", "smallserial", null, null, null, null},
                    {"id", "bigint", false, "nextval('id_seq'::regclass)", "bigserial", null, null, null, null},
                    {"plain_id", "bigint", true, null, null, null, null, null, null},
                    {"manual_id", "bigint", true, "nextval('shared_id_seq'::regclass)", null, null, null, null, null},
                    {"identity_id", "bigint", false, null, null, null, null, null, null}
                }
            )
        ));
        agent.connect(new ConnectParams());

        List<ColumnInfo> columns = agent.getColumns("public", "orders");

        assertEquals("smallserial", columns.get(0).getExtra());
        assertEquals("bigserial", columns.get(1).getExtra());
        assertNull(columns.get(2).getExtra());
        assertNull(columns.get(3).getExtra());
        assertNull(columns.get(4).getExtra());
        assertEquals("nextval('shared_id_seq'::regclass)", columns.get(3).getColumn_default());
    }

    @Test
    void genericDdlBuilderDoesNotInterpretPostgresSerialMarkers() {
        String ddl = DdlBuilder.buildTableDdl(
            "public",
            "orders",
            java.util.Collections.singletonList(new ColumnInfo(
                "id",
                "bigint",
                false,
                "nextval('shared_id_seq'::regclass)",
                true,
                "bigserial",
                null,
                null,
                null,
                null
            )),
            java.util.Collections.emptyList(),
            java.util.Collections.emptyList()
        );

        assertTrue(ddl.contains("\"id\" bigint NOT NULL DEFAULT nextval('shared_id_seq'::regclass)"), ddl);
        assertFalse(ddl.contains("bigserial"), ddl);
    }

    @Test
    void metadataQueriesSupportRenamedPostgresCatalogs() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(new PostgresLikeAgentProfile(
            PostgresLikeAgentTest.class.getName(),
            "jdbc:uxdb://{host}:{port}/{database}",
            52025,
            "ux_catalog",
            "ux_"
        ));
        agent.connect(new ConnectParams());

        agent.listDatabases();
        agent.listSchemas();
        agent.listTables("app");
        agent.listObjects("app");
        agent.getObjectSource("app", "refresh_orders", "FUNCTION");
        agent.getColumns("app", "orders");
        agent.listCheckConstraintsForTest("app", "orders");
        agent.listIndexes("app", "orders");
        agent.listForeignKeys("app", "orders");
        agent.listTriggers("app", "orders");

        String sql = String.join("\n", MetadataSqlFake.statements);

        assertTrue(sql.contains("ux_catalog.ux_database"), sql);
        assertTrue(sql.contains("ux_catalog.ux_namespace"), sql);
        assertTrue(sql.contains("ux_catalog.ux_class"), sql);
        assertTrue(sql.contains("ux_catalog.ux_proc"), sql);
        assertTrue(sql.contains("ux_catalog.ux_get_constraintdef"), sql);
        assertTrue(sql.contains("ux_catalog.ux_get_functiondef"), sql);
        assertTrue(sql.contains("ux_catalog.ux_get_expr"), sql);
        assertTrue(sql.contains("ux_catalog.ux_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
        assertFalse(sql.contains("pg_catalog"), sql);
        assertTrue(sql.contains("JOIN LATERAL"), sql);
        assertFalse(agent.getProfile().mapsCatalogAttributeArraysInJava());
    }

    @Test
    void mapsPgCatalogBooleanNullableValues() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(preparedConnection(
            resultSet(
                new String[]{"column_name"},
                new Object[][]{{"id"}}
            ),
            resultSet(
                new String[]{
                    "column_name",
                    "data_type",
                    "is_nullable",
                    "column_default",
                    "column_comment",
                    "numeric_precision",
                    "numeric_scale",
                    "character_maximum_length"
                },
                new Object[][]{
                    {"id", "integer", false, null, null, null, null, null},
                    {"name", "character varying(255)", true, null, "display name", null, null, 255}
                }
            )
        ));
        agent.connect(new ConnectParams());

        List<ColumnInfo> columns = agent.getColumns("public", "base_airspace");

        assertEquals(2, columns.size());
        assertTrue(columns.get(0).getIs_primary_key());
        assertFalse(columns.get(0).getIs_nullable());
        assertEquals("name", columns.get(1).getName());
        assertTrue(columns.get(1).getIs_nullable());
        assertEquals(Integer.valueOf(255), columns.get(1).getCharacter_maximum_length());
    }

    @Test
    void listIndexesPreservesRealColumnVsExpressionProvenance() {
        // PR #6312 review (round 2): the Highgo/Java Agent metadata path itself must carry
        // per-key column-vs-expression provenance, not just the native Rust postgres.rs path.
        // Fakes a mixed index: a plain column, a real column whose name is deliberately
        // collision-prone (the round-1 review's own "order item" example — spaces, so it would
        // be misclassified by the old character-based heuristic), and a genuine expression key
        // part sourced from pg_get_indexdef (attnum = 0, so a.attname comes back null and
        // COALESCE falls through to the expression text).
        String expressionKeyPart = "COALESCE(height, '-1'::integer::double precision)";
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(preparedConnection(resultSet(
            new String[]{"index_name", "index_type", "is_unique", "is_primary", "column_text", "is_expression"},
            new Object[][]{
                {"uq_tankong", "btree", true, false, "sta_id", false},
                {"uq_tankong", "btree", true, false, "order item", false},
                {"uq_tankong", "btree", true, false, expressionKeyPart, true}
            }
        )));
        agent.connect(new ConnectParams());

        List<IndexInfo> indexes = agent.listIndexes("public", "tankong_data");

        assertEquals(1, indexes.size());
        IndexInfo index = indexes.get(0);
        assertEquals(java.util.Arrays.asList("sta_id", "order item", expressionKeyPart), index.getColumns());
        assertEquals(java.util.Arrays.asList(false, false, true), index.getKey_is_expression());
        assertTrue(index.getIs_unique());
        assertFalse(index.getIs_primary());
        assertEquals("btree", index.getIndex_type());
        assertTrue(index.getKey_options().isEmpty());
    }

    @Test
    void listIndexesPreservesPerKeyOrderingAndSeparatesIncludedColumns() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(preparedConnection(resultSet(
            new String[]{
                "index_name", "index_type", "is_unique", "is_primary", "column_text",
                "is_expression", "nkeyatts", "key_position", "key_option"
            },
            new Object[][]{
                {"event_order_idx", "btree", false, false, "created_at", false, 4, 1, 1},
                {"event_order_idx", "btree", false, false, "tenant_id", false, 4, 2, 0},
                {"event_order_idx", "btree", false, false, "score", false, 4, 3, 2},
                {"event_order_idx", "btree", false, false, "lower(payload)", true, 4, 4, 3},
                {"event_order_idx", "btree", false, false, "payload", false, 4, 5, null}
            }
        )));
        agent.connect(new ConnectParams());

        IndexInfo index = agent.listIndexes("public", "event_log").get(0);

        assertEquals(java.util.Arrays.asList("created_at", "tenant_id", "score", "lower(payload)"), index.getColumns());
        assertEquals(java.util.Arrays.asList(false, false, false, true), index.getKey_is_expression());
        assertEquals(java.util.Arrays.asList(1, 0, 2, 3), index.getKey_options());
        assertEquals(java.util.Collections.singletonList("payload"), index.getIncluded_columns());
        com.google.gson.Gson gson = new com.google.gson.Gson();
        assertEquals(index, gson.fromJson(gson.toJson(index), IndexInfo.class));
    }

    @Test
    void listIndexesQueryLeftJoinsAttributesInsteadOfDroppingExpressionKeys() {
        // Regression guard for the actual #6295/#6312 bug: an inner JOIN on pg_attribute has no
        // matching row for an expression key part (attnum = 0), so it silently disappears from
        // the result instead of surfacing as an expression. The join must be a LEFT JOIN gated
        // on k.attnum > 0, and expression text must come from pg_get_indexdef.
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent();
        agent.connect(new ConnectParams());

        agent.listIndexes("app", "orders");

        String sql = String.join("\n", MetadataSqlFake.statements);
        assertTrue(sql.contains("LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum AND k.attnum > 0"), sql);
        assertTrue(sql.contains("pg_catalog.pg_get_indexdef(ix.indexrelid, k.n, true)"), sql);
        // #9988: a bare COALESCE(name, text) resolves to `name`, so PostgreSQL truncated a
        // long expression key part to 63 bytes and the rebuilt CREATE INDEX was invalid.
        assertTrue(sql.contains("COALESCE(a.attname::text, pg_catalog.pg_get_indexdef(ix.indexrelid, k.n, true)) AS column_text"), sql);
        assertTrue(sql.contains("ix.indisunique AND ix.indisvalid"), sql);
        assertTrue(sql.contains("pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
        assertTrue(sql.contains("ix.indoption[(k.n - 1)::int]"), sql);
        assertTrue(sql.contains("array_length(ix.indoption, 1) AS nkeyatts"), sql);
    }

    @Test
    void listIndexesPreservesPartialIndexPredicatesAcrossIndexShapes() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(preparedConnection(resultSet(
            new String[]{
                "index_name", "index_type", "is_unique", "is_primary", "filter_expr",
                "column_text", "is_expression", "nkeyatts", "key_position", "key_option"
            },
            new Object[][]{
                {"orders_pkey", "btree", true, true, null, "id", false, 1, 1, 0},
                {"idx_orders_active_id", "btree", true, false, "(deleted_at IS NULL)", "id", false, 1, 1, 0},
                {"idx_orders_tenant_expr", "btree", false, false, " ((status)::text = 'active'::text) ", "tenant_id", false, 2, 1, 1},
                {"idx_orders_tenant_expr", "btree", false, false, " ((status)::text = 'active'::text) ", "lower(code)", true, 2, 2, 0},
                {"idx_orders_tenant_expr", "btree", false, false, " ((status)::text = 'active'::text) ", "payload", false, 2, 3, null},
                {"idx_orders_blank_filter", "btree", false, false, "   ", "created_at", false, 1, 1, 0}
            }
        )));
        agent.connect(new ConnectParams());

        List<IndexInfo> indexes = agent.listIndexes("public", "orders");

        assertEquals(4, indexes.size());

        IndexInfo primary = indexes.get(0);
        assertEquals("orders_pkey", primary.getName());
        assertTrue(primary.getIs_primary());
        assertNull(primary.getFilter());

        IndexInfo simplePartial = indexes.get(1);
        assertEquals("idx_orders_active_id", simplePartial.getName());
        assertTrue(simplePartial.getIs_unique());
        assertFalse(simplePartial.getIs_primary());
        assertEquals(java.util.Collections.singletonList("id"), simplePartial.getColumns());
        assertEquals("(deleted_at IS NULL)", simplePartial.getFilter());

        IndexInfo compositePartial = indexes.get(2);
        assertEquals("idx_orders_tenant_expr", compositePartial.getName());
        assertEquals(java.util.Arrays.asList("tenant_id", "lower(code)"), compositePartial.getColumns());
        assertEquals(java.util.Arrays.asList(false, true), compositePartial.getKey_is_expression());
        assertEquals(java.util.Arrays.asList(1, 0), compositePartial.getKey_options());
        assertEquals(java.util.Collections.singletonList("payload"), compositePartial.getIncluded_columns());
        assertEquals("((status)::text = 'active'::text)", compositePartial.getFilter());

        IndexInfo blankFilter = indexes.get(3);
        assertEquals("idx_orders_blank_filter", blankFilter.getName());
        assertNull(blankFilter.getFilter());

        com.google.gson.Gson gson = new com.google.gson.Gson();
        String partialJson = gson.toJson(simplePartial);
        assertTrue(partialJson.contains("\"filter\":\"(deleted_at IS NULL)\""), partialJson);
        assertEquals(simplePartial, gson.fromJson(partialJson, IndexInfo.class));
        assertFalse(gson.toJson(primary).contains("\"filter\""));
    }

    @Test
    void listIndexesFromCatalogArraysPreservesPartialIndexPredicates() {
        PostgresLikeAgentProfile arrayMappedProfile = new PostgresLikeAgentProfile(
            PostgresLikeAgentTest.class.getName(),
            "jdbc:test://{host}:{port}/{database}"
        ).withCatalogAttributeArraysMappedInJava();

        TestPostgresLikeAgent sqlAgent = new TestPostgresLikeAgent(arrayMappedProfile);
        sqlAgent.connect(new ConnectParams());
        sqlAgent.listIndexes("app", "orders");
        String sql = String.join("\n", MetadataSqlFake.statements);
        assertTrue(sql.contains("pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);

        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(arrayMappedProfile, preparedConnection(
            resultSet(
                new String[]{"index_name", "index_type", "is_unique", "is_primary", "filter_expr", "column_numbers"},
                new Object[][]{
                    {"idx_orders_active", "btree", false, false, "(deleted_at IS NULL)", "1 2"},
                    {"idx_orders_full", "btree", true, false, null, "1"},
                    {"idx_orders_blank", "btree", false, false, "  ", "2"}
                }
            ),
            resultSet(
                new String[]{"attribute_number", "column_name"},
                new Object[][]{
                    {1, "id"},
                    {2, "tenant_id"}
                }
            )
        ));
        agent.connect(new ConnectParams());

        List<IndexInfo> indexes = agent.listIndexes("public", "orders");

        assertEquals(3, indexes.size());
        assertEquals(java.util.Arrays.asList("id", "tenant_id"), indexes.get(0).getColumns());
        assertEquals("(deleted_at IS NULL)", indexes.get(0).getFilter());
        assertNull(indexes.get(1).getFilter());
        assertNull(indexes.get(2).getFilter());
    }

    @Test
    void tableDdlRendersPartialIndexWhereClauseFromListIndexes() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent(preparedConnection(
            resultSet(
                new String[]{
                    "index_name", "index_type", "is_unique", "is_primary", "filter_expr",
                    "column_text", "is_expression", "nkeyatts", "key_position", "key_option"
                },
                new Object[][]{
                    {"idx_orders_active", "btree", false, false, "(deleted_at IS NULL)", "id", false, 1, 1, null},
                    {"idx_orders_all", "btree", false, false, null, "tenant_id", false, 1, 1, null}
                }
            ),
            resultSet(new String[]{"constraint_name", "column_name", "ref_table", "ref_column"}, new Object[][]{}),
            resultSet(new String[]{"constraint_name", "constraint_definition"}, new Object[][]{}),
            resultSet(new String[]{"table_comment"}, new Object[][]{}),
            resultSet(new String[]{"column_name"}, new Object[][]{{"id"}}),
            resultSet(
                new String[]{
                    "column_name", "data_type", "is_nullable", "column_default", "column_extra",
                    "column_comment", "numeric_precision", "numeric_scale", "character_maximum_length"
                },
                new Object[][]{
                    {"id", "bigint", false, null, null, null, null, null, null},
                    {"tenant_id", "bigint", false, null, null, null, null, null, null},
                    {"deleted_at", "timestamp without time zone", true, null, null, null, null, null, null}
                }
            )
        ));
        agent.connect(new ConnectParams());

        String ddl = agent.getTableDdl("public", "orders");

        assertTrue(
            ddl.contains("CREATE INDEX \"idx_orders_active\" ON \"public\".\"orders\" USING btree (\"id\") WHERE (deleted_at IS NULL);"),
            ddl
        );
        assertTrue(
            ddl.contains("CREATE INDEX \"idx_orders_all\" ON \"public\".\"orders\" USING btree (\"tenant_id\");"),
            ddl
        );
    }

    @Test
    void tableDdlIncludesNamedCheckConstraints() {
        ConstraintDdlAgent agent = new ConstraintDdlAgent();

        String ddl = agent.getTableDdl("public", "orders");

        assertTrue(
            ddl.contains("CONSTRAINT \"chk_balance_status\" CHECK (status = ANY (ARRAY['PLAN'::text, 'EXECUTION'::text]))"),
            ddl
        );
    }

    @Test
    void tableDdlFallsBackWhenCheckConstraintCatalogIsUnavailable() {
        ConstraintDdlAgent agent = new ConstraintDdlAgent(true);

        String ddl = agent.getTableDdl("public", "orders");

        assertTrue(ddl.startsWith("CREATE TABLE \"public\".\"orders\""), ddl);
        assertFalse(ddl.contains("CHECK"), ddl);
    }

    @Test
    void tableDdlRendersLegacySerialTypesAndPreservesOtherIntegerDefaults() {
        SerialDdlAgent agent = new SerialDdlAgent();

        String ddl = agent.getTableDdl("public", "orders");

        assertTrue(ddl.startsWith("CREATE TABLE \"public\".\"orders\" (\n"), ddl);
        assertTrue(ddl.contains("  \"id\" bigserial NOT NULL"), ddl);
        assertTrue(ddl.contains("  \"small_id\" smallserial"), ddl);
        assertTrue(ddl.contains("  \"plain_id\" bigint"), ddl);
        assertTrue(ddl.contains("  \"manual_id\" bigint DEFAULT nextval('shared_id_seq'::regclass)"), ddl);
        assertTrue(ddl.contains("  \"identity_id\" bigint NOT NULL DEFAULT nextval('identity_id_seq'::regclass)"), ddl);
        assertFalse(ddl.contains("\"id\" bigint DEFAULT nextval"), ddl);
        assertFalse(ddl.contains("\"small_id\" smallint DEFAULT nextval"), ddl);
    }

    @Test
    void postgisGeometryTypeNameDetection() {
        assertTrue(PostgresLikeAgent.isPostgisGeometryTypeName("geometry"));
        assertTrue(PostgresLikeAgent.isPostgisGeometryTypeName("GEOMETRY"));
        assertTrue(PostgresLikeAgent.isPostgisGeometryTypeName(" Geography "));
        assertTrue(PostgresLikeAgent.isPostgisGeometryTypeName("public.geometry"));
        assertTrue(PostgresLikeAgent.isPostgisGeometryTypeName("geometry(Point,4326)"));
        assertFalse(PostgresLikeAgent.isPostgisGeometryTypeName(""));
        assertFalse(PostgresLikeAgent.isPostgisGeometryTypeName(null));
        assertFalse(PostgresLikeAgent.isPostgisGeometryTypeName("text"));
        assertFalse(PostgresLikeAgent.isPostgisGeometryTypeName("vector"));
    }

    @Test
    void executeQueryDecodesGeometryColumnsToWktAndReportsColumnTypes() {
        TestPostgresLikeAgent agent = new TestPostgresLikeAgent();
        agent.connect(new ConnectParams());

        QueryResult result = JdbcExecutor.INSTANCE.readResultSet(
            GeometryResultSet.create(),
            5L,
            JdbcExecutor.DEFAULT_MAX_ROWS,
            agent.geometryAwareResolverForTest()
        );

        assertEquals(2, result.getColumns().size());
        assertEquals("id", result.getColumns().get(0));
        assertEquals("geom", result.getColumns().get(1));

        // column_types is reported via JDBC getColumnTypeName
        assertEquals(2, result.getColumn_types().size());
        assertEquals("int4", result.getColumn_types().get(0));
        assertEquals("geometry", result.getColumn_types().get(1));

        // The geometry cell is decoded to WKT (matches Rust ewkb_to_wkt fixture).
        assertEquals(1, result.getRows().size());
        assertEquals(1, result.getRows().get(0).get(0));
        assertEquals("POINT(116.397 39.908)", result.getRows().get(0).get(1));
        assertEquals(1, result.getSpatial_columns().size());
        assertEquals(1, result.getSpatial_columns().get(0).getColumn_index());
        assertEquals(4326, result.getSpatial_columns().get(0).getSrid());
    }

    @Test
    void normalizeCollapsesFirstNonNullSridPerColumn() {
        List<Object> firstRow = java.util.Arrays.asList(new SpatialValue("POINT(1 2)", null), "keep");
        List<Object> secondRow = java.util.Arrays.asList(new SpatialValue("POINT(3 4)", 4326), "keep");
        List<Object> thirdRow = java.util.Arrays.asList(new SpatialValue("POINT(5 6)", 3857), "keep");
        List<List<Object>> rows = java.util.Arrays.asList(firstRow, secondRow, thirdRow);

        QueryResult result = new QueryResult(
            java.util.Arrays.asList("geom", "note"),
            java.util.Arrays.asList("geometry", "text"),
            rows, 0L, 0L, false);

        assertEquals(
            java.util.Collections.singletonList(new SpatialColumn(0, 4326)),
            result.getSpatial_columns());
        assertEquals("POINT(1 2)", result.getRows().get(0).get(0));
        // Per-cell SRIDs are preserved for every row instead of collapsing:
        // unknown, then 4326, then 3857 in the same column.
        assertEquals(
            java.util.Arrays.asList(
                java.util.Arrays.asList(null, null),
                java.util.Arrays.asList(4326, null),
                java.util.Arrays.asList(3857, null)),
            result.getSpatial_values());
    }

    @Test
    void normalizeOmitsSpatialValuesForNonSpatialRows() {
        List<List<Object>> rows = java.util.Collections.singletonList(java.util.Arrays.asList(1, "plain text"));

        QueryResult result = new QueryResult(
            java.util.Arrays.asList("id", "note"),
            java.util.Arrays.asList("int4", "text"),
            rows, 0L, 0L, false);
        QueryPageResult page = new QueryPageResult(
            java.util.Arrays.asList("id", "note"),
            java.util.Arrays.asList("int4", "text"),
            rows, 0L, 0L, false, "session", false);

        assertTrue(result.getSpatial_columns().isEmpty());
        assertTrue(result.getSpatial_values().isEmpty());
        assertTrue(page.getSpatial_columns().isEmpty());
        assertTrue(page.getSpatial_values().isEmpty());
    }

    private static final class TestPostgresLikeAgent extends PostgresLikeAgent {
        private final Connection connection;

        private TestPostgresLikeAgent() {
            this((Connection) null);
        }

        private TestPostgresLikeAgent(Connection connection) {
            this(new PostgresLikeAgentProfile(
                PostgresLikeAgentTest.class.getName(),
                "jdbc:test://{host}:{port}/{database}"
            ), connection);
        }

        private TestPostgresLikeAgent(PostgresLikeAgentProfile profile) {
            this(profile, null);
        }

        private TestPostgresLikeAgent(PostgresLikeAgentProfile profile, Connection connection) {
            super(profile);
            this.connection = connection;
        }

        @Override
        protected Connection openConnection(ConnectParams params) {
            if (connection != null) {
                return connection;
            }
            return MetadataSqlFake.connection();
        }

        JdbcExecutor.ColumnAwareResultValueReader geometryAwareResolverForTest() {
            return (rs, index, sqlType, columnTypeName) -> {
                if (PostgresLikeAgent.isPostgisGeometryTypeName(columnTypeName)) {
                    Object raw = rs.getObject(index);
                    if (rs.wasNull() || raw == null) {
                        return null;
                    }
                    return EwkbWktDecoder.decodeSpatial(raw);
                }
                if (sqlType == Types.INTEGER) {
                    return rs.getInt(index);
                }
                return rs.getObject(index);
            };
        }

        List<CheckConstraintInfo> listCheckConstraintsForTest(String schema, String table) {
            return listCheckConstraints(schema, table);
        }
    }

    private static final class ConstraintDdlAgent extends PostgresLikeAgent {
        private final boolean failCheckConstraintLookup;

        private ConstraintDdlAgent() {
            this(false);
        }

        private ConstraintDdlAgent(boolean failCheckConstraintLookup) {
            super(new PostgresLikeAgentProfile(
                PostgresLikeAgentTest.class.getName(),
                "jdbc:test://{host}:{port}/{database}"
            ));
            this.failCheckConstraintLookup = failCheckConstraintLookup;
        }

        @Override
        public List<ColumnInfo> getColumns(String schema, String table) {
            return java.util.Arrays.asList(
                new ColumnInfo("id", "bigint", false, null, true),
                new ColumnInfo("status", "character varying", false, "'PLAN'::character varying", false)
            );
        }

        @Override
        public List<IndexInfo> listIndexes(String schema, String table) {
            return java.util.Collections.emptyList();
        }

        @Override
        public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
            return java.util.Collections.emptyList();
        }

        @Override
        protected List<CheckConstraintInfo> listCheckConstraints(String schema, String table) {
            if (failCheckConstraintLookup) {
                throw new RuntimeException("pg_get_constraintdef is unavailable");
            }
            return java.util.Collections.singletonList(new CheckConstraintInfo(
                "chk_balance_status",
                "CHECK (status = ANY (ARRAY['PLAN'::text, 'EXECUTION'::text]))"
            ));
        }
    }

    private static final class SerialDdlAgent extends PostgresLikeAgent {
        private SerialDdlAgent() {
            super(new PostgresLikeAgentProfile(
                PostgresLikeAgentTest.class.getName(),
                "jdbc:test://{host}:{port}/{database}"
            ));
        }

        @Override
        public List<ColumnInfo> getColumns(String schema, String table) {
            return java.util.Arrays.asList(
                new ColumnInfo("id", "bigint", false, "nextval('id_seq'::regclass)", true, "bigserial", null, null, null, null),
                new ColumnInfo("small_id", "smallint", true, "nextval('small_id_seq'::regclass)", false, "smallserial", null, null, null, null),
                new ColumnInfo("plain_id", "bigint", true, null, false),
                new ColumnInfo("manual_id", "bigint", true, "nextval('shared_id_seq'::regclass)", false),
                new ColumnInfo("identity_id", "bigint", false, "nextval('identity_id_seq'::regclass)", false, "generated by default as identity", null, null, null, null)
            );
        }

        @Override
        public List<IndexInfo> listIndexes(String schema, String table) {
            return java.util.Collections.emptyList();
        }

        @Override
        public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
            return java.util.Collections.emptyList();
        }
    }

    private static Connection preparedConnection(ResultSet... resultSets) {
        int[] resultSetIndex = {0};
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("prepareStatement".equals(name)) {
                    return proxy(PreparedStatement.class, new MethodHandler() {
                        @Override
                        public Object handle(Method method, Object[] args) {
                            String name = method.getName();
                            if ("executeQuery".equals(name)) {
                                int current = Math.min(resultSetIndex[0], resultSets.length - 1);
                                resultSetIndex[0] += 1;
                                return resultSets[current];
                            }
                            if ("setString".equals(name) || "close".equals(name)) {
                                return null;
                            }
                            return defaultValue(method.getReturnType());
                        }
                    });
                }
                if ("isClosed".equals(name)) {
                    return false;
                }
                if ("close".equals(name)) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static ResultSet resultSet(String[] columns, Object[][] rows) {
        int[] index = {-1};
        boolean[] wasNull = {false};
        return proxy(ResultSet.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("next".equals(name)) {
                    index[0] += 1;
                    return index[0] < rows.length;
                }
                if ("getString".equals(name)) {
                    Object value = columnValue(columns, rows[index[0]], args[0]);
                    wasNull[0] = value == null;
                    return value == null ? null : String.valueOf(value);
                }
                if ("getBoolean".equals(name)) {
                    Object value = columnValue(columns, rows[index[0]], args[0]);
                    wasNull[0] = value == null;
                    if (value instanceof Boolean) {
                        return value;
                    }
                    if (value instanceof Number) {
                        return ((Number) value).intValue() != 0;
                    }
                    String text = String.valueOf(value);
                    return "1".equals(text)
                        || "t".equalsIgnoreCase(text)
                        || "true".equalsIgnoreCase(text)
                        || "yes".equalsIgnoreCase(text);
                }
                if ("getInt".equals(name)) {
                    Object value = columnValue(columns, rows[index[0]], args[0]);
                    wasNull[0] = value == null;
                    if (value instanceof Number) {
                        return ((Number) value).intValue();
                    }
                    return value == null ? 0 : Integer.parseInt(String.valueOf(value));
                }
                if ("getObject".equals(name)) {
                    Object value = columnValue(columns, rows[index[0]], args[0]);
                    wasNull[0] = value == null;
                    return value;
                }
                if ("wasNull".equals(name)) {
                    return wasNull[0];
                }
                if ("close".equals(name)) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Object columnValue(String[] columns, Object[] row, Object key) {
        if (key instanceof Number) {
            return row[((Number) key).intValue() - 1];
        }
        for (int i = 0; i < columns.length; i++) {
            if (columns[i].equalsIgnoreCase(String.valueOf(key))) {
                return row[i];
            }
        }
        return null;
    }

    private static <T> T proxy(Class<T> type, final MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) {
                return handler.handle(method, args);
            }
        };
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler));
    }

    private static Object defaultValue(Class<?> type) {
        if (Boolean.TYPE.equals(type)) {
            return false;
        }
        if (Byte.TYPE.equals(type)) {
            return (byte) 0;
        }
        if (Short.TYPE.equals(type)) {
            return (short) 0;
        }
        if (Integer.TYPE.equals(type)) {
            return 0;
        }
        if (Long.TYPE.equals(type)) {
            return 0L;
        }
        if (Float.TYPE.equals(type)) {
            return 0f;
        }
        if (Double.TYPE.equals(type)) {
            return 0.0d;
        }
        if (Character.TYPE.equals(type)) {
            return '\0';
        }
        return null;
    }

    private static final class GeometryResultSet {
        static ResultSet create() {
            ResultSetMetaData meta = (ResultSetMetaData) Proxy.newProxyInstance(
                GeometryResultSet.class.getClassLoader(),
                new Class<?>[]{ResultSetMetaData.class},
                (proxy, method, args) -> {
                    switch (method.getName()) {
                        case "getColumnCount":
                            return 2;
                        case "getColumnLabel":
                        case "getColumnName":
                            return ((Integer) args[0]) == 1 ? "id" : "geom";
                        case "getColumnType":
                            return ((Integer) args[0]) == 1 ? Types.INTEGER : Types.OTHER;
                        case "getColumnTypeName":
                            return ((Integer) args[0]) == 1 ? "int4" : "geometry";
                        default:
                            return null;
                    }
                }
            );

            // POINT(116.397 39.908) with SRID=4326, little-endian.
            String hex = "0101000020E6100000C520B07268195D404E62105839F44340";
            byte[] geomBytes = parseHex(hex);

            int[] cursor = new int[]{0}; // 0 = before first row
            return (ResultSet) Proxy.newProxyInstance(
                GeometryResultSet.class.getClassLoader(),
                new Class<?>[]{ResultSet.class},
                (proxy, method, args) -> {
                    String name = method.getName();
                    switch (name) {
                        case "getMetaData":
                            return meta;
                        case "next":
                            cursor[0] += 1;
                            return cursor[0] == 1;
                        case "getInt":
                            return cursor[0] == 1 ? 1 : 0;
                        case "getObject":
                            return ((Integer) args[0]) == 2 ? geomBytes : 1;
                        case "wasNull":
                            return false;
                        case "close":
                            return null;
                        default:
                            return defaultPrimitive(method.getReturnType());
                    }
                }
            );
        }

        private static byte[] parseHex(String s) {
            byte[] out = new byte[s.length() / 2];
            for (int i = 0; i < out.length; i++) {
                int hi = Character.digit(s.charAt(i * 2), 16);
                int lo = Character.digit(s.charAt(i * 2 + 1), 16);
                out[i] = (byte) ((hi << 4) | lo);
            }
            return out;
        }

        private static Object defaultPrimitive(Class<?> t) {
            if (Boolean.TYPE.equals(t)) return false;
            if (Integer.TYPE.equals(t)) return 0;
            if (Long.TYPE.equals(t)) return 0L;
            if (Double.TYPE.equals(t)) return 0.0;
            return null;
        }
    }

    private static final class MetadataSqlFake {
        private static final List<String> statements = new ArrayList<String>();

        private static Connection connection() {
            statements.clear();
            return proxy(Connection.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("prepareStatement".equals(name)) {
                        statements.add((String) args[0]);
                        return preparedStatement();
                    }
                    if ("isClosed".equals(name)) {
                        return false;
                    }
                    if ("close".equals(name)) {
                        return null;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private static PreparedStatement preparedStatement() {
            final ResultSet resultSet = emptyResultSet();
            return proxy(PreparedStatement.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("executeQuery".equals(name)) {
                        return resultSet;
                    }
                    if ("setString".equals(name)) {
                        statements.add("param:" + args[0] + "=" + args[1]);
                        return null;
                    }
                    if ("close".equals(name)) {
                        return null;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private static ResultSet emptyResultSet() {
            final ResultSetMetaData metadata = proxy(ResultSetMetaData.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    if ("getColumnCount".equals(method.getName())) {
                        return 0;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
            return proxy(ResultSet.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("next".equals(name)) {
                        return false;
                    }
                    if ("getMetaData".equals(name)) {
                        return metadata;
                    }
                    if ("close".equals(name)) {
                        return null;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }
    }

    private interface MethodHandler {
        Object handle(Method method, Object[] args);
    }
}

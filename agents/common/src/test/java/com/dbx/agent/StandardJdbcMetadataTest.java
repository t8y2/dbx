package com.dbx.agent;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class StandardJdbcMetadataTest {
    private final JdbcAgentProfile profile = new JdbcAgentProfile(
        "example.Driver",
        "jdbc:example://{host}:{port}/{database}",
        0,
        false,
        Collections.singleton("SYS"),
        Arrays.asList("TABLE", "VIEW", "BASE TABLE")
    );

    @Test
    void listsSchemasWithFilteringAndStableOrdering() {
        Connection conn = connection(
            rows(row("TABLE_SCHEM", "APP"), row("TABLE_SCHEM", "SYS"), row("TABLE_SCHEM", "PUBLIC")),
            rows(),
            rows(),
            rows(),
            rows(),
            rows()
        );

        assertEquals(Arrays.asList("APP", "PUBLIC"), StandardJdbcMetadata.INSTANCE.listSchemas(conn, profile));
    }

    @Test
    void scopesSchemasToTheConnectionCatalog() {
        AtomicReference<Object[]> capturedArgs = new AtomicReference<>();
        AtomicInteger schemaCalls = new AtomicInteger();
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getSchemas".equals(method.getName())) {
                    schemaCalls.incrementAndGet();
                    capturedArgs.set(args);
                    return rows(row("TABLE_SCHEM", "APP"));
                }
                return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                if ("getCatalog".equals(method.getName())) {
                    return "regular_catalog";
                }
                return defaultValue(method.getReturnType());
            }
        });

        assertEquals(List.of("APP"), StandardJdbcMetadata.INSTANCE.listSchemas(conn, profile, "initial_catalog"));
        assertEquals("regular_catalog", capturedArgs.get()[0]);
        assertEquals(null, capturedArgs.get()[1]);
        assertEquals(1, schemaCalls.get());
    }

    @ParameterizedTest
    @CsvSource({"false, false, true", "true, false, true", "false, true, true", "false, false, false"})
    void retriesEmptyCatalogSchemasBeforeAddingCurrentSchema(boolean fallbackFails, boolean currentCatalog, boolean fallbackEnabled) {
        List<String> catalogs = new ArrayList<>();
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getSchemas".equals(method.getName())) {
                    String catalog = (String) args[0];
                    catalogs.add(catalog);
                    if (catalog != null) {
                        return rows();
                    }
                    if (fallbackFails) {
                        throw new UnsupportedOperationException("Unscoped schemas unavailable");
                    }
                    return rows(row("TABLE_SCHEM", "DBX_USER"), row("TABLE_SCHEM", "DBX_DEMO"), row("TABLE_SCHEM", "SYS"));
                }
                return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                if ("getCatalog".equals(method.getName())) {
                    return currentCatalog ? "HXE" : null;
                }
                if ("getSchema".equals(method.getName())) {
                    return "DBX_USER";
                }
                return defaultValue(method.getReturnType());
            }
        });

        JdbcAgentProfile effectiveProfile = fallbackEnabled ? profile : new JdbcAgentProfile("example.Driver", "jdbc:example:") {
            @Override
            public boolean getCatalogFallbackEnabled() {
                return false;
            }
        };
        assertEquals(
            fallbackFails || !fallbackEnabled ? List.of("DBX_USER") : List.of("DBX_DEMO", "DBX_USER"),
            StandardJdbcMetadata.INSTANCE.listSchemas(conn, effectiveProfile, currentCatalog ? "initial_catalog" : "HXE")
        );
        assertEquals(fallbackEnabled ? Arrays.asList("HXE", null) : List.of("HXE"), catalogs);
    }

    @Test
    void listsSchemasWhenConnectionGetSchemaIsUnsupported() {
        Connection conn = connection(
            rows(row("TABLE_SCHEM", "APP"), row("TABLE_SCHEM", "PUBLIC")),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            true
        );

        assertEquals(Arrays.asList("APP", "PUBLIC"), StandardJdbcMetadata.INSTANCE.listSchemas(conn, profile));
    }

    @Test
    void listsSchemasWhenConnectionGetSchemaThrowsAbstractMethodError() {
        Connection conn = connection(
            rows(row("TABLE_SCHEM", "APP"), row("TABLE_SCHEM", "PUBLIC")),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            UnsupportedSchemaCall.ABSTRACT_METHOD_ERROR
        );

        assertEquals(Arrays.asList("APP", "PUBLIC"), StandardJdbcMetadata.INSTANCE.listSchemas(conn, profile));
    }

    @Test
    void listsSchemasWithEmptyResultWhenDriverSchemaMetadataIsUnsupported() {
        Connection conn = connection(
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            UnsupportedSchemaCall.METADATA_AND_CONNECTION_ABSTRACT_METHOD_ERROR
        );

        assertEquals(Collections.emptyList(), StandardJdbcMetadata.INSTANCE.listSchemas(conn, profile));
    }

    @Test
    void listsTablesWithNormalizedTypesAndStableOrdering() {
        Connection conn = connection(
            rows(),
            rows(row("TABLE_NAME", "ZETA", "TABLE_TYPE", "BASE TABLE", "REMARKS", "last"),
                row("TABLE_NAME", "ALPHA", "TABLE_TYPE", "VIEW", "REMARKS", "first")),
            rows(),
            rows(),
            rows(),
            rows()
        );

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, profile, "", "APP");

        assertEquals("ALPHA", tables.get(0).getName());
        assertEquals("VIEW", tables.get(0).getTable_type());
        assertEquals("ZETA", tables.get(1).getName());
        assertEquals("TABLE", tables.get(1).getTable_type());
    }

    @Test
    void listsProceduresAndFunctionsFromJdbcRoutineMetadata() {
        Connection conn = routineConnection(
            rows(
                row("PROCEDURE_NAME", "PROCESS_ORDER", "REMARKS", "processes an order"),
                row("PROCEDURE_NAME", "SHARED_ROUTINE", "REMARKS", null)
            ),
            rows(
                row("FUNCTION_NAME", "CALCULATE_TOTAL", "REMARKS", "calculates a total"),
                row("FUNCTION_NAME", "SHARED_ROUTINE", "REMARKS", null)
            )
        );
        MetadataListConstraints constraints =
            new MetadataListConstraints(null, null, null, Collections.singletonList("PROCEDURE"));

        List<ObjectInfo> objects = StandardJdbcMetadata.INSTANCE.listObjects(conn, profile, "", "APP", constraints);

        assertEquals(2, objects.size());
        assertEquals("PROCESS_ORDER", objects.get(0).getName());
        assertEquals("PROCEDURE", objects.get(0).getObject_type());
        assertEquals("SHARED_ROUTINE", objects.get(1).getName());
        assertEquals("PROCEDURE", objects.get(1).getObject_type());
    }

    @Test
    void stripsSqlServerProcedureGroupSuffix() {
        Connection conn = routineConnection(
            "Microsoft SQL Server",
            rows(
                row("PROCEDURE_NAME", "dt_addtosourcecontrol;1", "REMARKS", null),
                row("PROCEDURE_NAME", "dt_addtosourcecontrol_u;1", "REMARKS", null)
            ),
            rows()
        );
        MetadataListConstraints constraints =
            new MetadataListConstraints(null, null, null, Collections.singletonList("PROCEDURE"));

        List<ObjectInfo> objects = StandardJdbcMetadata.INSTANCE.listObjects(conn, profile, "", "APP", constraints);

        assertEquals(2, objects.size());
        assertEquals("dt_addtosourcecontrol", objects.get(0).getName());
        assertEquals("dt_addtosourcecontrol_u", objects.get(1).getName());
    }

    @Test
    void keepsRoutineSuffixesForNonSqlServerDrivers() {
        Connection conn = routineConnection(
            "PostgreSQL",
            rows(row("PROCEDURE_NAME", "proc;1", "REMARKS", null)),
            rows()
        );
        MetadataListConstraints constraints =
            new MetadataListConstraints(null, null, null, Collections.singletonList("PROCEDURE"));

        List<ObjectInfo> objects = StandardJdbcMetadata.INSTANCE.listObjects(conn, profile, "", "APP", constraints);

        assertEquals(1, objects.size());
        assertEquals("proc;1", objects.get(0).getName());
    }

    @Test
    void listsDataTypesFromJdbcTypeInfo() {
        Connection conn = connection(
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            UnsupportedSchemaCall.NONE,
            null,
            null,
            null,
            null,
            rows(row("TYPE_NAME", "INTEGER"), row("TYPE_NAME", "VARCHAR"), row("TYPE_NAME", "integer"))
        );

        assertEquals(Arrays.asList("INTEGER", "VARCHAR"), StandardJdbcMetadata.INSTANCE.listDataTypes(conn));
    }

    @Test
    void listTablesUsesDriverTableTypesWithinProfileAllowList() {
        AtomicReference<String[]> capturedTypes = new AtomicReference<>();
        Connection conn = connection(
            rows(),
            rows(row("TABLE_NAME", "ORDERS", "TABLE_TYPE", "TABLE", "REMARKS", null)),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(
                row("TABLE_TYPE", "TABLE"),
                row("TABLE_TYPE", "LOCAL TEMPORARY"),
                row("TABLE_TYPE", "BASE TABLE")
            ),
            capturedTypes
        );

        StandardJdbcMetadata.INSTANCE.listTables(conn, profile, "", "APP");

        assertEquals(Arrays.asList("TABLE", "BASE TABLE"), Arrays.asList(capturedTypes.get()));
    }

    @Test
    void listTablesAllowsHanaColumnAndRowTables() {
        JdbcAgentProfile hanaProfile = new JdbcAgentProfile(
            "com.sap.db.jdbc.Driver",
            "jdbc:sap://{host}:{port}/?databaseName={database}",
            30015,
            false,
            Collections.emptySet(),
            Arrays.asList("COLUMN TABLE", "ROW TABLE", "TABLE", "VIEW")
        );
        AtomicReference<String[]> capturedTypes = new AtomicReference<>();
        Connection conn = connection(
            rows(),
            rows(
                row("TABLE_NAME", "ORDERS", "TABLE_TYPE", "COLUMN TABLE", "REMARKS", null),
                row("TABLE_NAME", "AUDIT_LOG", "TABLE_TYPE", "ROW TABLE", "REMARKS", null),
                row("TABLE_NAME", "ACTIVE_ORDERS", "TABLE_TYPE", "VIEW", "REMARKS", null)
            ),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(
                row("TABLE_TYPE", "COLUMN TABLE"),
                row("TABLE_TYPE", "ROW TABLE"),
                row("TABLE_TYPE", "VIEW")
            ),
            capturedTypes
        );

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, hanaProfile, "", "APP");

        assertEquals(Arrays.asList("COLUMN TABLE", "ROW TABLE", "VIEW"), Arrays.asList(capturedTypes.get()));
        assertEquals(Arrays.asList("ACTIVE_ORDERS", "AUDIT_LOG", "ORDERS"), Arrays.asList(
            tables.get(0).getName(),
            tables.get(1).getName(),
            tables.get(2).getName()
        ));
        assertEquals("VIEW", tables.get(0).getTable_type());
        assertEquals("TABLE", tables.get(1).getTable_type());
        assertEquals("TABLE", tables.get(2).getTable_type());
    }

    @Test
    void listTablesEscapesUnderscoreInHanaSysSchema() {
        // HANA 的 _SYS_RT 等 schema 名含下划线，JDBC schemaPattern 把 _ 当作通配符，
        // 若不转义会误匹配 _xSYSxRT 等其他 schema。HANA 驱动 getSearchStringEscape() 返回 "\\"。
        AtomicReference<Object[]> capturedArgs = new AtomicReference<>();
        Connection conn = schemaEscapeConnection("\\", rows(
            row("TABLE_NAME", "RT_OBJECTS", "TABLE_TYPE", "TABLE", "REMARKS", null)
        ), capturedArgs);

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, profile, "", "_SYS_RT");

        assertEquals(1, tables.size());
        assertEquals("RT_OBJECTS", tables.get(0).getName());
        // schema 第二个参数应转义为 _\_S\_Y\_S\_R\_T（HANA 转义符为反斜杠）
        assertEquals("\\_SYS\\_RT", capturedArgs.get()[1]);
    }

    @Test
    void listTablesEscapesPercentInQuotedSchema() {
        // 被引号引用、含 % 的 schema（如 "SALES%2024"），% 是通配符，必须转义。
        AtomicReference<Object[]> capturedArgs = new AtomicReference<>();
        Connection conn = schemaEscapeConnection("\\", rows(
            row("TABLE_NAME", "ORDERS_2024", "TABLE_TYPE", "TABLE", "REMARKS", null)
        ), capturedArgs);

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, profile, "", "SALES%2024");

        assertEquals(1, tables.size());
        assertEquals("ORDERS_2024", tables.get(0).getName());
        assertEquals("SALES\\%2024", capturedArgs.get()[1]);
    }

    @Test
    void listTablesLeavesPlainSchemaUntouched() {
        // 普通 schema（无 _ 和 %）不应被转义，且仍作为 schemaPattern 传入。
        AtomicReference<Object[]> capturedArgs = new AtomicReference<>();
        Connection conn = schemaEscapeConnection("\\", rows(
            row("TABLE_NAME", "ORDERS", "TABLE_TYPE", "TABLE", "REMARKS", null)
        ), capturedArgs);

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, profile, "", "SALES");

        assertEquals(1, tables.size());
        assertEquals("ORDERS", tables.get(0).getName());
        assertEquals("SALES", capturedArgs.get()[1]);
    }

    @Test
    void listTablesFallsBackWhenSearchEscapeUnavailable() {
        // 驱动不支持 getSearchStringEscape() 时，schema 原样返回（不做转义），不抛异常。
        AtomicReference<Object[]> capturedArgs = new AtomicReference<>();
        Connection conn = schemaEscapeConnection(null, rows(
            row("TABLE_NAME", "ORDERS", "TABLE_TYPE", "TABLE", "REMARKS", null)
        ), capturedArgs);

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, profile, "", "SALES");

        assertEquals(1, tables.size());
        assertEquals("SALES", capturedArgs.get()[1]);
    }

    @Test
    void listTablesSkipsEscapeWhenProfileDisablesWildcards() {
        // databend 等驱动的 getSearchStringEscape() 返回 "\\"，但 getTables 把 _ 当字面量且忽略转义，
        // 转义含 _ 的库名（如 my_db）会返回 0 行（#8114）。profile.escapeSchemaWildcards=false 时应原样传入。
        JdbcAgentProfile noEscapeProfile = new JdbcAgentProfile(
            "example.Driver",
            "jdbc:example://{host}:{port}/{database}",
            0,
            false,
            Collections.emptySet(),
            Arrays.asList("TABLE", "VIEW", "BASE TABLE"),
            "\"",
            "USE",
            true,
            false,
            false,
            false,
            false
        );
        AtomicReference<Object[]> capturedArgs = new AtomicReference<>();
        Connection conn = schemaEscapeConnection("\\", rows(
            row("TABLE_NAME", "A", "TABLE_TYPE", "TABLE", "REMARKS", null)
        ), capturedArgs);

        List<TableInfo> tables = StandardJdbcMetadata.INSTANCE.listTables(conn, noEscapeProfile, "", "my_db");

        assertEquals(1, tables.size());
        assertEquals("A", tables.get(0).getName());
        // 关闭转义：schemaPattern 应为原始 "my_db"，而非 "my\\_db"
        assertEquals("my_db", capturedArgs.get()[1]);
    }

    private static Connection schemaEscapeConnection(String searchEscape, ResultSet tables, AtomicReference<Object[]> capturedArgs) {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("getTables".equals(name)) {
                    if (capturedArgs != null) {
                        capturedArgs.set(args);
                    }
                    return tables;
                }
                if ("getTableTypes".equals(name)) {
                    return rows(row("TABLE_TYPE", "TABLE"));
                }
                if ("getSearchStringEscape".equals(name)) {
                    if (searchEscape == null) {
                        throw new UnsupportedOperationException("escape unavailable");
                    }
                    return searchEscape;
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    @Test
    void mapsColumnsWithPrimaryKeysAndLengths() {
        Connection conn = connection(
            rows(),
            rows(),
            rows(row("COLUMN_NAME", "ID")),
            rows(row(
                "COLUMN_NAME", "ID",
                "TYPE_NAME", "INTEGER",
                "NULLABLE", DatabaseMetaData.columnNoNulls,
                "COLUMN_DEF", null,
                "REMARKS", "identifier",
                "COLUMN_SIZE", 10,
                "DECIMAL_DIGITS", 0
            ), row(
                "COLUMN_NAME", "NAME",
                "TYPE_NAME", "VARCHAR",
                "NULLABLE", DatabaseMetaData.columnNullable,
                "COLUMN_DEF", null,
                "REMARKS", null,
                "COLUMN_SIZE", 64,
                "DECIMAL_DIGITS", 0
            )),
            rows(),
            rows()
        );

        List<ColumnInfo> columns = StandardJdbcMetadata.INSTANCE.getColumns(conn, profile, "", "APP", "ORDERS");

        assertEquals("ID", columns.get(0).getName());
        assertTrue(columns.get(0).getIs_primary_key());
        assertFalse(columns.get(0).getIs_nullable());
        assertEquals("NAME", columns.get(1).getName());
        assertEquals(Integer.valueOf(64), columns.get(1).getCharacter_maximum_length());
    }

    @Test
    void retriesCaseInsensitiveTableMetadataWithTheCanonicalTableName() {
        JdbcAgentProfile caseInsensitiveProfile = new JdbcAgentProfile(
            "example.Driver",
            "jdbc:example://{host}:{port}/{database}",
            0,
            false,
            Collections.emptySet(),
            Collections.singletonList("TABLE")
        ) {
            @Override
            public boolean getCaseInsensitiveTableMetadata() {
                return true;
            }
        };
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("getTables".equals(name)) {
                    return rows(row("TABLE_NAME", "ORDERS"));
                }
                if ("getPrimaryKeys".equals(name)) {
                    return "ORDERS".equals(args[2]) ? rows(row("COLUMN_NAME", "ID")) : rows();
                }
                if ("getColumns".equals(name)) {
                    return "ORDERS".equals(args[2]) ? rows(row(
                        "COLUMN_NAME", "ID",
                        "TYPE_NAME", "INTEGER",
                        "NULLABLE", DatabaseMetaData.columnNoNulls,
                        "COLUMN_SIZE", 10,
                        "DECIMAL_DIGITS", 0
                    )) : rows();
                }
                if ("getIndexInfo".equals(name)) {
                    return "ORDERS".equals(args[2]) ? rows(row(
                        "INDEX_NAME", "PK_ORDERS",
                        "COLUMN_NAME", "ID",
                        "ORDINAL_POSITION", (short) 1,
                        "NON_UNIQUE", false
                    )) : rows();
                }
                return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                return "getMetaData".equals(method.getName()) ? meta : defaultValue(method.getReturnType());
            }
        });

        List<ColumnInfo> columns = StandardJdbcMetadata.INSTANCE.getColumns(
            conn,
            caseInsensitiveProfile,
            null,
            "APP",
            "orders"
        );
        List<IndexInfo> indexes = StandardJdbcMetadata.INSTANCE.listIndexes(
            conn,
            caseInsensitiveProfile,
            null,
            "APP",
            "orders"
        );

        assertEquals(1, columns.size());
        assertEquals("ID", columns.get(0).getName());
        assertTrue(columns.get(0).getIs_primary_key());
        assertEquals(1, indexes.size());
        assertEquals(Collections.singletonList("ID"), indexes.get(0).getColumns());
    }

    @Test
    void marksPrimaryKeysFromConfiguredCatalogWhenColumnsAlreadyLoaded() {
        Connection conn = catalogPrimaryKeyFallbackConnection(
            "TENANTDB",
            rows(),
            rows(row("COLUMN_NAME", "ID")),
            orderColumns()
        );

        List<ColumnInfo> columns = StandardJdbcMetadata.INSTANCE.getColumns(conn, profile, "TENANTDB", "APP", "ORDERS");

        assertEquals("ID", columns.get(0).getName());
        assertTrue(columns.get(0).getIs_primary_key());
        assertFalse(columns.get(0).getIs_nullable());
        assertEquals("NAME", columns.get(1).getName());
        assertFalse(columns.get(1).getIs_primary_key());
        assertEquals(Integer.valueOf(64), columns.get(1).getCharacter_maximum_length());
    }

    @Test
    void doesNotMarkPrimaryKeysFromConfiguredCatalogWhenFallbackUnavailable() {
        JdbcAgentProfile fallbackDisabledProfile = new JdbcAgentProfile(
            "example.Driver",
            "jdbc:example://{host}:{port}/{database}",
            0,
            false,
            Collections.emptySet(),
            Collections.singletonList("TABLE"),
            "\"",
            "SET SCHEMA",
            false,
            false,
            false,
            false
        );
        Connection disabledConn = catalogPrimaryKeyFallbackConnection(
            "TENANTDB",
            rows(),
            rows(row("COLUMN_NAME", "ID")),
            orderColumns()
        );

        List<ColumnInfo> disabledColumns = StandardJdbcMetadata.INSTANCE.getColumns(disabledConn, fallbackDisabledProfile, "TENANTDB", "APP", "ORDERS");

        assertFalse(disabledColumns.get(0).getIs_primary_key());

        Connection emptyCatalogConn = catalogPrimaryKeyFallbackConnection(
            "TENANTDB",
            rows(),
            rows(row("COLUMN_NAME", "ID")),
            orderColumns()
        );

        List<ColumnInfo> emptyCatalogColumns = StandardJdbcMetadata.INSTANCE.getColumns(emptyCatalogConn, profile, " ", "APP", "ORDERS");

        assertFalse(emptyCatalogColumns.get(0).getIs_primary_key());
    }

    @Test
    void groupsIndexColumnsInOrdinalOrder() {
        Connection conn = connection(
            rows(),
            rows(),
            rows(),
            rows(),
            rows(row("INDEX_NAME", "IDX_ORDERS", "COLUMN_NAME", "B", "ORDINAL_POSITION", (short) 2, "NON_UNIQUE", true),
                row("INDEX_NAME", "IDX_ORDERS", "COLUMN_NAME", "A", "ORDINAL_POSITION", (short) 1, "NON_UNIQUE", true)),
            rows()
        );

        List<IndexInfo> indexes = StandardJdbcMetadata.INSTANCE.listIndexes(conn, profile, null, "APP", "ORDERS");

        assertEquals(1, indexes.size());
        assertEquals(Arrays.asList("A", "B"), indexes.get(0).getColumns());
        assertFalse(indexes.get(0).getIs_unique());
    }

    @Test
    void listIndexesUsesConfiguredCatalogOnlyWhenProfileAllowsFallback() {
        Connection enabledConn = catalogIndexFallbackConnection(
            "TENANTDB",
            rows(),
            rows(row("INDEX_NAME", "IDX_ORDERS", "COLUMN_NAME", "ID", "ORDINAL_POSITION", (short) 1, "NON_UNIQUE", false))
        );

        List<IndexInfo> enabledIndexes = StandardJdbcMetadata.INSTANCE.listIndexes(
            enabledConn,
            profile,
            "TENANTDB",
            "APP",
            "ORDERS"
        );

        assertEquals(1, enabledIndexes.size());

        JdbcAgentProfile fallbackDisabledProfile = new JdbcAgentProfile(
            "example.Driver",
            "jdbc:example://{host}:{port}/{database}",
            0,
            false,
            Collections.emptySet(),
            Collections.singletonList("TABLE"),
            "\"",
            "SET SCHEMA",
            false,
            false,
            false,
            false
        );
        Connection disabledConn = catalogIndexFallbackConnection(
            "TENANTDB",
            rows(),
            rows(row("INDEX_NAME", "IDX_ORDERS", "COLUMN_NAME", "ID", "ORDINAL_POSITION", (short) 1, "NON_UNIQUE", false))
        );

        List<IndexInfo> disabledIndexes = StandardJdbcMetadata.INSTANCE.listIndexes(
            disabledConn,
            fallbackDisabledProfile,
            "TENANTDB",
            "APP",
            "ORDERS"
        );

        assertTrue(disabledIndexes.isEmpty());
    }

    @Test
    void mapsForeignKeysAndEmptyTriggers() {
        Connection conn = connection(
            rows(),
            rows(),
            rows(),
            rows(),
            rows(),
            rows(row("FK_NAME", null, "FKCOLUMN_NAME", "CUSTOMER_ID", "PKTABLE_NAME", "CUSTOMERS", "PKCOLUMN_NAME", "ID"))
        );

        List<ForeignKeyInfo> foreignKeys = StandardJdbcMetadata.INSTANCE.listForeignKeys(conn, "APP", "ORDERS");

        assertEquals("", foreignKeys.get(0).getName());
        assertEquals("CUSTOMER_ID", foreignKeys.get(0).getColumn());
        assertEquals(Collections.emptyList(), StandardJdbcMetadata.INSTANCE.listTriggers("APP", "ORDERS"));
    }

    @Test
    void unscopedCompletionPreservesSchemasForSubsequentColumnLookup() throws Exception {
        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:completion_schemas");
             Statement sql = conn.createStatement()) {
            sql.execute("CREATE SCHEMA APP");
            sql.execute("CREATE SCHEMA \"SalesApp\"");
            sql.execute("CREATE TABLE APP.CT_CITYAREA (APP_ID INT)");
            sql.execute("CREATE TABLE \"SalesApp\".CT_CITYAREA (SALES_ID INT)");

            CompletionAssistantResponse tables = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(
                conn, profile, null,
                request(null, null, "CT_CITYAREA", List.of(CompletionAssistantObjectKind.TABLE), null)
            );

            assertEquals(List.of("APP", "SalesApp"), tables.getCandidates().stream()
                .map(CompletionAssistantCandidate::getSchema).sorted().toList());
            for (CompletionAssistantCandidate table : tables.getCandidates()) {
                CompletionAssistantResponse columns = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(
                    conn, profile, null,
                    request(null, table.getSchema(), "", List.of(CompletionAssistantObjectKind.COLUMN), table.getName())
                );
                assertEquals(List.of("APP".equals(table.getSchema()) ? "APP_ID" : "SALES_ID"),
                    columns.getCandidates().stream().map(CompletionAssistantCandidate::getName).toList());
            }
        }
    }

    @ParameterizedTest
    @CsvSource({",APP", "'',APP", "'   ',APP", "ActualOwner,ActualOwner"})
    void completionUsesRowSchemaWithRequestedSchemaFallback(String rowSchema, String expectedSchema) {
        Connection conn = connection(
            rows(),
            rows(row("TABLE_NAME", "ACCOUNTS", "TABLE_TYPE", "TABLE", "TABLE_SCHEM", rowSchema)),
            rows(), rows(), rows(), rows()
        );

        CompletionAssistantResponse tables = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(
            conn, profile, "sales",
            request("sales", "APP", "ACC", List.of(CompletionAssistantObjectKind.TABLE), null)
        );

        assertEquals(expectedSchema, tables.getCandidates().get(0).getSchema());
    }

    @Test
    void completionAssistantSearchesTablesAndColumnsWithServerSideMasks() {
        AtomicReference<Object[]> capturedTableArgs = new AtomicReference<>();
        AtomicReference<Object[]> capturedColumnArgs = new AtomicReference<>();
        Connection conn = connection(
            rows(),
            rows(
                row("TABLE_NAME", "ACCOUNTS", "TABLE_TYPE", "TABLE", "REMARKS", "account table"),
                row("TABLE_NAME", "ACCOUNT_VIEW", "TABLE_TYPE", "VIEW", "REMARKS", null)
            ),
            rows(),
            rows(row("COLUMN_NAME", "DISPLAY_NAME", "TYPE_NAME", "VARCHAR", "NULLABLE", DatabaseMetaData.columnNullable, "COLUMN_DEF", null, "REMARKS", "display")),
            rows(),
            rows(),
            UnsupportedSchemaCall.NONE,
            rows(row("TABLE_TYPE", "TABLE"), row("TABLE_TYPE", "VIEW")),
            null,
            capturedTableArgs,
            capturedColumnArgs
        );

        CompletionAssistantRequest tablesRequest = request("sales", "APP", "ACC", Arrays.asList(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.VIEW), null);
        CompletionAssistantResponse tables = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "sales", tablesRequest);

        assertEquals(2, tables.getCandidates().size());
        assertEquals(CompletionAssistantCandidateKind.TABLE, tables.getCandidates().get(0).getKind());
        assertEquals("ACC%", capturedTableArgs.get()[2]);

        CompletionAssistantRequest columnsRequest = request("sales", "APP", "DISPLAY", Collections.singletonList(CompletionAssistantObjectKind.COLUMN), "ACCOUNTS");
        CompletionAssistantResponse columns = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "sales", columnsRequest);

        assertEquals(1, columns.getCandidates().size());
        assertEquals("DISPLAY_NAME", columns.getCandidates().get(0).getName());
        assertEquals("VARCHAR", columns.getCandidates().get(0).getData_type());
        assertEquals("ACCOUNTS", capturedColumnArgs.get()[2]);
        assertEquals("DISPLAY%", capturedColumnArgs.get()[3]);
    }

    @ParameterizedTest
    @CsvSource(value = {
        "/|DBX_I7539_1001|DBX/_I7539/_1001%",
        "/|A/B_%|A//B/_/%%",
        "\\|A\\B_%|A\\\\B\\_\\%%",
        "''|A_%|A_%%",
        "|A_%|A_%%",
        "/|''|%"
    }, delimiter = '|')
    void completionUsesDriverEscapeForTableAndColumnMasks(String escape, String mask, String prefixPattern) {
        for (CompletionAssistantMatchMode mode : Arrays.asList(CompletionAssistantMatchMode.PREFIX, CompletionAssistantMatchMode.CONTAINS)) {
            for (CompletionAssistantObjectKind kind : Arrays.asList(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.COLUMN)) {
                AtomicReference<String> capturedPattern = new AtomicReference<>();
                DatabaseMetaData meta = proxy(DatabaseMetaData.class, (method, args) -> {
                    switch (method.getName()) {
                        case "getSearchStringEscape": return escape;
                        case "getTableTypes": return rows(row("TABLE_TYPE", "TABLE"));
                        case "getTables":
                            capturedPattern.set((String) args[2]);
                            return rows(row("TABLE_NAME", mask + "MATCH", "TABLE_TYPE", "TABLE"));
                        case "getColumns":
                            capturedPattern.set((String) args[3]);
                            return rows(row("COLUMN_NAME", mask + "MATCH", "TYPE_NAME", "VARCHAR"));
                        default: return defaultValue(method.getReturnType());
                    }
                });
                Connection conn = proxy(Connection.class, (method, args) ->
                    "getMetaData".equals(method.getName()) ? meta : defaultValue(method.getReturnType()));
                CompletionAssistantRequest request = request("sales", "APP", mask, Collections.singletonList(kind), "ACCOUNTS");
                setField(request, "match_mode", mode);

                CompletionAssistantResponse result = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "sales", request);

                String expected = mode == CompletionAssistantMatchMode.CONTAINS && !mask.isEmpty() ? "%" + prefixPattern : prefixPattern;
                assertEquals(expected, capturedPattern.get(), kind + " " + mode);
                assertEquals(mask + "MATCH", result.getCandidates().get(0).getName());
            }
        }
    }

    @ParameterizedTest
    @CsvSource(value = {
        "/|A_B|A/_B",
        "/|A%B|A/%B",
        "/|A/B_%|A//B/_/%",
        "\\|A\\B_%|A\\\\B\\_\\%",
        "/|ACCOUNTS|ACCOUNTS",
        "''|A_B|A_B"
    }, delimiter = '|')
    void completionEscapesExactParentTable(String escape, String table, String expectedPattern) {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getSearchStringEscape": return escape;
                case "getColumns":
                    assertEquals(expectedPattern, args[2]);
                    assertEquals("ID%", args[3]);
                    return rows(row("TABLE_NAME", table, "COLUMN_NAME", "ID", "TYPE_NAME", "INTEGER"));
                default: return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? meta : defaultValue(method.getReturnType()));
        CompletionAssistantRequest request = request("sales", "APP", "ID", Collections.singletonList(CompletionAssistantObjectKind.COLUMN), table);

        CompletionAssistantResponse result = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "sales", request);

        assertEquals(1, result.getCandidates().size());
        assertEquals("ID", result.getCandidates().get(0).getName());
        assertEquals(table, result.getCandidates().get(0).getParent_name());
    }

    @Test
    void completionFallsBackToFuzzySubsequencePatternWhenContainsMisses() {
        List<String> tablePatterns = new ArrayList<>();
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getSearchStringEscape":
                    return "\\";
                case "getTableTypes":
                    return rows(row("TABLE_TYPE", "TABLE"));
                case "getTables":
                    String pattern = (String) args[2];
                    tablePatterns.add(pattern);
                    if ("%Z%M%E%S%S%".equals(pattern)) {
                        return rows(
                            row("TABLE_NAME", "ZMEST_MESSAGE", "TABLE_TYPE", "TABLE", "TABLE_SCHEM", "SAPHANADB"),
                            row("TABLE_NAME", "Z_OTHER_TABLE", "TABLE_TYPE", "TABLE", "TABLE_SCHEM", "SAPHANADB")
                        );
                    }
                    return rows();
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? meta : defaultValue(method.getReturnType()));
        CompletionAssistantRequest request = request("HXE", "SAPHANADB", "ZMESS", List.of(CompletionAssistantObjectKind.TABLE), null);
        setField(request, "match_mode", CompletionAssistantMatchMode.CONTAINS);

        CompletionAssistantResponse result = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "HXE", request);

        assertEquals(List.of("%ZMESS%", "%Z%M%E%S%S%"), tablePatterns);
        assertEquals(1, result.getCandidates().size());
        assertEquals("ZMEST_MESSAGE", result.getCandidates().get(0).getName());
        assertEquals("SAPHANADB", result.getCandidates().get(0).getSchema());
    }

    @Test
    void completionFallsBackToNullCatalogWhenDatabaseCatalogReturnsNoRows() {
        List<String> tableCatalogs = new ArrayList<>();
        List<String> columnCatalogs = new ArrayList<>();
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getSearchStringEscape":
                    return "\\";
                case "getTableTypes":
                    return rows(row("TABLE_TYPE", "TABLE"));
                case "getTables":
                    tableCatalogs.add((String) args[0]);
                    return args[0] == null
                        ? rows(row("TABLE_NAME", "ZMEST_MESSAGE", "TABLE_TYPE", "TABLE", "TABLE_SCHEM", "SAPHANADB"))
                        : rows();
                case "getColumns":
                    columnCatalogs.add((String) args[0]);
                    return args[0] == null
                        ? rows(row("COLUMN_NAME", "MSG_ID", "TYPE_NAME", "NVARCHAR", "REMARKS", null))
                        : rows();
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? meta : defaultValue(method.getReturnType()));

        CompletionAssistantRequest tableRequest = request("HXE", "SAPHANADB", "ZMES", List.of(CompletionAssistantObjectKind.TABLE), null);
        CompletionAssistantResponse tables = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "HXE", tableRequest);
        assertEquals(Arrays.asList("HXE", null), tableCatalogs);
        assertEquals(List.of("ZMEST_MESSAGE"), tables.getCandidates().stream().map(CompletionAssistantCandidate::getName).toList());

        CompletionAssistantRequest columnRequest = request("HXE", "SAPHANADB", "MSG", List.of(CompletionAssistantObjectKind.COLUMN), "ZMEST_MESSAGE");
        CompletionAssistantResponse columns = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "HXE", columnRequest);
        assertEquals(Arrays.asList("HXE", null), columnCatalogs);
        assertEquals(List.of("MSG_ID"), columns.getCandidates().stream().map(CompletionAssistantCandidate::getName).toList());
    }

    @Test
    void completionFiltersOtherCatalogsBeforeApplyingTableAndColumnLimits() {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getSearchStringEscape":
                    return "\\";
                case "getTableTypes":
                    return rows(row("TABLE_TYPE", "TABLE"));
                case "getTables":
                    return args[0] != null ? rows() : rows(
                        row("TABLE_CAT", "OTHER", "TABLE_NAME", "ORDERS_ARCHIVE", "TABLE_TYPE", "TABLE"),
                        row("TABLE_CAT", "SALES", "TABLE_NAME", "ORDERS", "TABLE_TYPE", "TABLE")
                    );
                case "getColumns":
                    return args[0] != null ? rows() : rows(
                        row("TABLE_CAT", "OTHER", "COLUMN_NAME", "ORDER_NOTE", "TYPE_NAME", "VARCHAR"),
                        row("TABLE_CAT", "SALES", "COLUMN_NAME", "ORDER_ID", "TYPE_NAME", "INT")
                    );
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? meta : defaultValue(method.getReturnType()));

        for (var kind : List.of(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.COLUMN)) {
            boolean table = kind == CompletionAssistantObjectKind.TABLE;
            var query = request("SALES", "APP", "ORDER", List.of(kind), table ? null : "ORDERS");
            setField(query, "max_results", 1);
            var result = StandardJdbcMetadata.INSTANCE.completionAssistantSearch(conn, profile, "SALES", query);
            assertEquals(List.of(table ? "ORDERS" : "ORDER_ID"),
                result.getCandidates().stream().map(CompletionAssistantCandidate::getName).toList());
        }
    }

    @Test
    void listsOracleTriggersInTheSchemaObjectGroup() throws Exception {
        try (Connection connection = oracleFixture()) {
            List<ObjectInfo> objects = StandardJdbcMetadata.INSTANCE.listObjects(
                connection, oracleProfile(), "ORCL", "APP", MetadataListConstraints.NONE);

            List<ObjectInfo> triggers = objects.stream()
                .filter(object -> "TRIGGER".equals(object.getObject_type()))
                .collect(Collectors.toList());
            assertEquals(1, triggers.size());
            ObjectInfo trigger = triggers.get(0);
            assertEquals("Trigger A", trigger.getName());
            assertEquals("APP", trigger.getSchema());
            assertNotNull(trigger.getTrigger());
            assertEquals("Trigger A", trigger.getTrigger().getName());
            assertEquals("PARENT_OWNER", trigger.getParent_schema());
            assertEquals("PARENT_TABLE", trigger.getParent_name());
        }
    }

    @Test
    void nonOracleConnectionsNeverReadTheOracleTriggerDictionary() {
        AtomicInteger preparedStatements = new AtomicInteger();
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getTables".equals(method.getName())) {
                    return rows(row("TABLE_NAME", "T", "TABLE_TYPE", "TABLE", "REMARKS", null));
                }
                if ("getDatabaseProductName".equals(method.getName())) {
                    return "PostgreSQL";
                }
                if ("getTableTypes".equals(method.getName())) {
                    return rows(row("TABLE_TYPE", "TABLE"));
                }
                return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                if ("prepareStatement".equals(method.getName())) {
                    preparedStatements.incrementAndGet();
                }
                return defaultValue(method.getReturnType());
            }
        });

        List<ObjectInfo> objects = StandardJdbcMetadata.INSTANCE.listObjects(
            conn, profile, "postgres", "public", MetadataListConstraints.NONE);
        assertEquals(0, preparedStatements.get());
        assertTrue(objects.stream().noneMatch(object -> "TRIGGER".equals(object.getObject_type())));
    }

    @Test
    void oracleTriggerReadFailureKeepsTheRestOfTheObjectGroup() throws Exception {
        try (Connection h2 = oracleH2Fixture()) {
            h2.createStatement().execute("DROP TABLE ALL_TRIGGERS");
            List<ObjectInfo> objects = StandardJdbcMetadata.INSTANCE.listObjects(
                asOracleConnection(h2), oracleProfile(), "ORCL", "APP", MetadataListConstraints.NONE);
            assertTrue(objects.stream().noneMatch(object -> "TRIGGER".equals(object.getObject_type())));
        }
    }

    private static JdbcAgentProfile oracleProfile() {
        return new JdbcAgentProfile(
            "oracle.jdbc.OracleDriver",
            "jdbc:oracle:thin:@{host}:{port}/{database}",
            1521,
            false,
            Collections.singleton("SYS"),
            Arrays.asList("TABLE", "VIEW")
        );
    }

    /**
     * An Oracle-flavoured connection whose ALL_TRIGGERS dictionary answers the
     * schema-level trigger query used by the object tree's 触发器 group.
     */
    private static Connection oracleFixture() throws Exception {
        return asOracleConnection(oracleH2Fixture());
    }

    private static Connection oracleH2Fixture() throws Exception {
        Connection h2 = java.sql.DriverManager.getConnection(
            "jdbc:h2:mem:" + java.util.UUID.randomUUID() + ";MODE=Oracle;NON_KEYWORDS=SEQUENCE,POSITION,LINE");
        try (var statement = h2.createStatement()) {
            statement.execute("CREATE TABLE ALL_TRIGGERS (OWNER VARCHAR, TRIGGER_NAME VARCHAR, TRIGGERING_EVENT VARCHAR, TRIGGER_TYPE VARCHAR, STATUS VARCHAR, TABLE_OWNER VARCHAR, TABLE_NAME VARCHAR, BASE_OBJECT_TYPE VARCHAR, WHEN_CLAUSE VARCHAR, REFERENCING_NAMES VARCHAR, DESCRIPTION VARCHAR, TRIGGER_BODY CLOB)");
            statement.execute("CREATE TABLE ALL_OBJECTS (OWNER VARCHAR, OBJECT_NAME VARCHAR, OBJECT_TYPE VARCHAR, OBJECT_ID BIGINT, LAST_DDL_TIME TIMESTAMP, STATUS VARCHAR)");
        }
        try (java.sql.PreparedStatement statement = h2.prepareStatement(
            "INSERT INTO ALL_TRIGGERS VALUES ('APP', 'Trigger A', 'INSERT', 'BEFORE EACH ROW', 'ENABLED', 'PARENT_OWNER', 'PARENT_TABLE', 'TABLE', NULL, NULL, NULL, 'BEGIN NULL; END;')")) {
            statement.executeUpdate();
        }
        try (java.sql.PreparedStatement statement = h2.prepareStatement(
            "INSERT INTO ALL_OBJECTS VALUES ('APP', 'Trigger A', 'TRIGGER', 42, CURRENT_TIMESTAMP, 'VALID')")) {
            statement.executeUpdate();
        }
        return h2;
    }

    /**
     * The Oracle JDBC driver reports "Oracle" as its product name; H2 cannot, so the
     * fixture connection is wrapped to answer like the real driver.
     */
    private static Connection asOracleConnection(Connection delegate) {
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    DatabaseMetaData meta = (DatabaseMetaData) invoke(method, delegate, args);
                    return proxy(DatabaseMetaData.class, new MethodHandler() {
                        @Override
                        public Object handle(Method inner, Object[] innerArgs) {
                            if ("getDatabaseProductName".equals(inner.getName())) {
                                return "Oracle";
                            }
                            return invoke(inner, meta, innerArgs);
                        }
                    });
                }
                return invoke(method, delegate, args);
            }
        });
    }

    private static Object invoke(Method method, Object target, Object[] args) {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException error) {
            Throwable cause = error.getCause();
            if (cause instanceof RuntimeException runtime) {
                throw runtime;
            }
            if (cause instanceof Error fatal) {
                throw fatal;
            }
            throw new IllegalStateException(cause);
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys
    ) {
        return connection(schemas, tables, primaryKeys, columns, indexes, foreignKeys, false);
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys,
        boolean unsupportedGetSchema
    ) {
        return connection(
            schemas,
            tables,
            primaryKeys,
            columns,
            indexes,
            foreignKeys,
            unsupportedGetSchema ? UnsupportedSchemaCall.RUNTIME_EXCEPTION : UnsupportedSchemaCall.NONE,
            null,
            null
        );
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys,
        UnsupportedSchemaCall unsupportedSchemaCall
    ) {
        return connection(schemas, tables, primaryKeys, columns, indexes, foreignKeys, unsupportedSchemaCall, null, null);
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys,
        ResultSet tableTypes,
        AtomicReference<String[]> capturedTableTypes
    ) {
        return connection(schemas, tables, primaryKeys, columns, indexes, foreignKeys, UnsupportedSchemaCall.NONE, tableTypes, capturedTableTypes);
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys,
        UnsupportedSchemaCall unsupportedSchemaCall,
        ResultSet tableTypes,
        AtomicReference<String[]> capturedTableTypes
    ) {
        return connection(schemas, tables, primaryKeys, columns, indexes, foreignKeys, unsupportedSchemaCall, tableTypes, capturedTableTypes, null, null);
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys,
        UnsupportedSchemaCall unsupportedSchemaCall,
        ResultSet tableTypes,
        AtomicReference<String[]> capturedTableTypes,
        AtomicReference<Object[]> capturedTableArgs,
        AtomicReference<Object[]> capturedColumnArgs
    ) {
        return connection(
            schemas,
            tables,
            primaryKeys,
            columns,
            indexes,
            foreignKeys,
            unsupportedSchemaCall,
            tableTypes,
            capturedTableTypes,
            capturedTableArgs,
            capturedColumnArgs,
            null
        );
    }

    private static Connection connection(
        ResultSet schemas,
        ResultSet tables,
        ResultSet primaryKeys,
        ResultSet columns,
        ResultSet indexes,
        ResultSet foreignKeys,
        UnsupportedSchemaCall unsupportedSchemaCall,
        ResultSet tableTypes,
        AtomicReference<String[]> capturedTableTypes,
        AtomicReference<Object[]> capturedTableArgs,
        AtomicReference<Object[]> capturedColumnArgs,
        ResultSet dataTypes
    ) {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("getSchemas".equals(name)) {
                    if (unsupportedSchemaCall == UnsupportedSchemaCall.METADATA_AND_CONNECTION_ABSTRACT_METHOD_ERROR) {
                        throw new AbstractMethodError("Unimplemented method: getSchemas()");
                    }
                    return schemas;
                }
                if ("getTables".equals(name)) {
                    if (capturedTableArgs != null) {
                        capturedTableArgs.set(args);
                    }
                    if (capturedTableTypes != null && args != null && args.length > 3) {
                        capturedTableTypes.set((String[]) args[3]);
                    }
                    return tables;
                }
                if ("getTableTypes".equals(name) && tableTypes != null) {
                    return tableTypes;
                }
                if ("getTypeInfo".equals(name) && dataTypes != null) {
                    return dataTypes;
                }
                if ("getPrimaryKeys".equals(name)) {
                    return primaryKeys;
                }
                if ("getColumns".equals(name)) {
                    if (capturedColumnArgs != null) {
                        capturedColumnArgs.set(args);
                    }
                    return columns;
                }
                if ("getIndexInfo".equals(name)) {
                    return indexes;
                }
                if ("getImportedKeys".equals(name)) {
                    return foreignKeys;
                }
                if ("getCatalogs".equals(name)) {
                    return rows();
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                if ("getSchema".equals(method.getName())) {
                    if (unsupportedSchemaCall == UnsupportedSchemaCall.RUNTIME_EXCEPTION) {
                        throw new RuntimeException("Unimplemented method: getSchema()");
                    }
                    if (unsupportedSchemaCall == UnsupportedSchemaCall.ABSTRACT_METHOD_ERROR
                        || unsupportedSchemaCall == UnsupportedSchemaCall.METADATA_AND_CONNECTION_ABSTRACT_METHOD_ERROR) {
                        throw new AbstractMethodError("Unimplemented method: getSchema()");
                    }
                    return null;
                }
                if ("getCatalog".equals(method.getName())) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection catalogIndexFallbackConnection(
        String fallbackCatalog,
        ResultSet defaultIndexes,
        ResultSet fallbackIndexes
    ) {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getIndexInfo".equals(method.getName())) {
                    return fallbackCatalog.equals(args[0]) ? fallbackIndexes : defaultIndexes;
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection catalogPrimaryKeyFallbackConnection(
        String fallbackCatalog,
        ResultSet defaultPrimaryKeys,
        ResultSet fallbackPrimaryKeys,
        ResultSet columns
    ) {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("getPrimaryKeys".equals(name)) {
                    return fallbackCatalog.equals(args[0]) ? fallbackPrimaryKeys : defaultPrimaryKeys;
                }
                if ("getColumns".equals(name)) {
                    return columns;
                }
                if ("getCatalogs".equals(name)) {
                    return rows();
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection routineConnection(ResultSet procedures, ResultSet functions) {
        return routineConnection(null, procedures, functions);
    }

    private static Connection routineConnection(String productName, ResultSet procedures, ResultSet functions) {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("getDatabaseProductName".equals(name)) {
                    return productName;
                }
                if ("getTables".equals(name) || "getTableTypes".equals(name)) {
                    return rows();
                }
                if ("getProcedures".equals(name)) {
                    return procedures;
                }
                if ("getFunctions".equals(name)) {
                    return functions;
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getMetaData".equals(method.getName())) {
                    return meta;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static ResultSet orderColumns() {
        return rows(row(
            "COLUMN_NAME", "ID",
            "TYPE_NAME", "INTEGER",
            "NULLABLE", DatabaseMetaData.columnNoNulls,
            "COLUMN_DEF", null,
            "REMARKS", "identifier",
            "COLUMN_SIZE", 10,
            "DECIMAL_DIGITS", 0
        ), row(
            "COLUMN_NAME", "NAME",
            "TYPE_NAME", "VARCHAR",
            "NULLABLE", DatabaseMetaData.columnNullable,
            "COLUMN_DEF", null,
            "REMARKS", null,
            "COLUMN_SIZE", 64,
            "DECIMAL_DIGITS", 0
        ));
    }

    private static ResultSet rows(Map<String, Object>... rows) {
        return proxy(ResultSet.class, new MethodHandler() {
            private int index = -1;

            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("next".equals(name)) {
                    index += 1;
                    return index < rows.length;
                }
                if ("close".equals(name)) {
                    return null;
                }
                Object value = rows[index].get(args[0]);
                if ("getString".equals(name)) {
                    return value == null ? null : String.valueOf(value);
                }
                if ("getObject".equals(name)) {
                    return value;
                }
                if ("getInt".equals(name)) {
                    return value instanceof Number ? ((Number) value).intValue() : 0;
                }
                if ("getShort".equals(name)) {
                    return value instanceof Number ? ((Number) value).shortValue() : 0;
                }
                if ("getBoolean".equals(name)) {
                    return value instanceof Boolean && (Boolean) value;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Map<String, Object> row(Object... values) {
        Map<String, Object> row = new LinkedHashMap<>();
        for (int i = 0; i < values.length; i += 2) {
            row.put(String.valueOf(values[i]), values[i + 1]);
        }
        return row;
    }

    private static CompletionAssistantRequest request(
        String database,
        String schema,
        String mask,
        List<CompletionAssistantObjectKind> kinds,
        String parentName
    ) {
        CompletionAssistantRequest request = new CompletionAssistantRequest();
        setField(request, "database", database);
        setField(request, "schema", schema);
        setField(request, "mask", mask);
        setField(request, "object_kinds", kinds);
        setField(request, "parent_schema", schema);
        setField(request, "parent_name", parentName);
        setField(request, "max_results", 10);
        setField(request, "match_mode", CompletionAssistantMatchMode.PREFIX);
        return request;
    }

    private static void setField(Object target, String name, Object value) {
        try {
            java.lang.reflect.Field field = target.getClass().getDeclaredField(name);
            field.setAccessible(true);
            field.set(target, value);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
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

    private interface MethodHandler {
        Object handle(Method method, Object[] args);
    }

    private enum UnsupportedSchemaCall {
        NONE,
        RUNTIME_EXCEPTION,
        ABSTRACT_METHOD_ERROR,
        METADATA_AND_CONNECTION_ABSTRACT_METHOD_ERROR
    }
}

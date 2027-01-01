package com.dbx.agent.dameng;

import com.dbx.agent.AbstractJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.ForeignKeyInfo;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MetadataReadOptions;
import com.dbx.agent.AgentRpcTestSupport;
import com.dbx.agent.AgentProtocol;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.PartitionInfo;
import com.dbx.agent.TableInfo;
import com.dbx.agent.TriggerInfo;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.io.StringReader;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLNonTransientConnectionException;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

class DamengAgentMetadataTest {
    @Test
    void exactTriggerSourceRpcRetainsLongDdlAndIndependentErrors() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        String ddl = "CREATE TRIGGER \" Owner \".\" Trigger \" BEFORE INSERT ON \" Parent Owner \".\" Parent \" FOR EACH ROW BEGIN /* " + "中文😀".repeat(12_000) + " */ NULL; END;";
        TestSupport.setPrivateConnection(agent, exactTriggerConnection(calls, "TABLE", ddl, null));
        JsonObject request = new JsonObject();
        request.addProperty("id", 1);
        request.addProperty("method", AgentProtocol.METHOD_GET_OBJECT_SOURCE);
        request.add("params", JsonParser.parseString("{\"schema\":\" Owner \",\"name\":\" Trigger \",\"object_type\":\"TRIGGER\",\"identity_mode\":\"exact\"}"));
        JsonObject response = JsonParser.parseString(AgentRpcTestSupport.handleRequest(agent, request.toString())).getAsJsonObject();
        Assertions.assertFalse(response.has("error"), response.toString());
        ObjectSource source = new Gson().fromJson(response.get("result"), ObjectSource.class);
        Assertions.assertEquals(ddl, source.getSource());
        Assertions.assertEquals("dm", source.getTrigger().getOracle_metadata().engine());
        Assertions.assertEquals("9007199254740993", source.getTrigger().getOracle_metadata().objectId());
        Assertions.assertFalse(source.getTrigger().getEnabled());
        Assertions.assertFalse(source.getTrigger().getValid());
        Assertions.assertTrue(source.getTrigger().getOracle_metadata().definition().complete());
        Assertions.assertEquals("Missing procedure", source.getTrigger().getOracle_metadata().errors().get(0).text());
        Assertions.assertTrue(calls.contains("bind:1= Owner "), calls.toString());
        Assertions.assertTrue(calls.contains("bind:2= Trigger "), calls.toString());
    }

    @Test
    void exactTriggerDiscoveryPreservesNonTableScopesAndPagesBeforeEnrichment() {
        for (String scope : List.of("TABLE", "VIEW", "SCHEMA", "DATABASE", "TIMER")) {
            DamengAgent agent = new DamengAgent();
            List<String> calls = new ArrayList<>();
            TestSupport.setPrivateConnection(agent, exactTriggerConnection(calls, scope, "", null));
            ObjectInfo object = agent.listObjects(" Owner ", new MetadataListConstraints("trig", 1, 2, List.of("TRIGGER")), MetadataReadOptions.EXACT).get(0);
            Assertions.assertEquals(scope, object.getTrigger().getOracle_metadata().scope());
            if (List.of("TABLE", "VIEW").contains(scope)) Assertions.assertEquals(" Parent Owner ", object.getParent_schema());
            else {
                Assertions.assertNull(object.getParent_name());
                Assertions.assertNull(object.getParent_schema());
                Assertions.assertNull(object.getTrigger().getOracle_metadata().parent());
            }
            Assertions.assertTrue(calls.get(0).contains("UPPER(o.OBJECT_NAME)"), calls.toString());
            Assertions.assertTrue(calls.get(0).contains("o.OBJECT_TYPE IN"), calls.toString());
            Assertions.assertTrue(calls.contains("bind:1= Owner "), calls.toString());
            Assertions.assertNull(object.getTrigger().getStatement());
        }
    }

    @Test
    void exactBodyOnlyAndDeniedSourceRemainVisibleButIncomplete() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, exactTriggerConnection(new ArrayList<>(), "TABLE", "", new SQLException("ORA-01031: insufficient privileges", "42501", 1031)));
        ObjectSource source = agent.getObjectSource(" Owner ", " Trigger ", "TRIGGER", MetadataReadOptions.EXACT);
        Assertions.assertEquals("BEGIN NULL; END;", source.getSource());
        Assertions.assertFalse(source.getTrigger().getOracle_metadata().definition().complete());
        Assertions.assertEquals("denied", source.getTrigger().getOracle_metadata().reads().get("definition").state());
    }

    @Test
    void exactRequestDoesNotTurnLegacyDm6MetadataIntoANewContract() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, legacyMetadataConnection(new ArrayList<>()));
        setLegacyJdbcMetadata(agent, true);
        Assertions.assertTrue(agent.listTriggers("APP", "USERS", MetadataReadOptions.EXACT).isEmpty());
    }

    @Test
    void detectsLegacyDamengMetadataFromDatabaseVersion() {
        Assertions.assertTrue(DamengAgent.usesLegacyJdbcMetadata(versionConnection(6, "6.0.2.79")));
        Assertions.assertFalse(DamengAgent.usesLegacyJdbcMetadata(versionConnection(8, "8.1.5.45")));
        Assertions.assertTrue(DamengAgent.usesLegacyJdbcMetadata(versionConnection(0, "DM Database Server x64 V6.0.2.79")));
    }

    @Test
    void legacyDamengUsesJdbcMetadataWithoutQueryingDm8CatalogViews() {
        DamengAgent agent = new DamengAgent();
        List<String> metadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, legacyMetadataConnection(metadataCalls));
        setLegacyJdbcMetadata(agent, true);

        List<DatabaseInfo> databases = agent.listDatabases();
        List<String> schemas = agent.listSchemas();
        List<TableInfo> tables = agent.listTables("DBX_TEST");

        Assertions.assertEquals(List.of("DBX_TEST", "SYSDBA"), databases.stream().map(DatabaseInfo::getName).toList());
        Assertions.assertEquals(List.of("DBX_TEST", "SYSDBA"), schemas);
        Assertions.assertEquals(List.of("CONNECTION_SMOKE"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertTrue(metadataCalls.contains("getSchemas"), metadataCalls.toString());
        Assertions.assertTrue(metadataCalls.contains("getTables:DBX\\_TEST"), metadataCalls.toString());
    }

    @Test
    void legacyDamengNamesTheConstraintOfThePrimaryKey() {
        List<List<Object>> key = List.of(List.of((short) 2, "LINE", "PK_ORDERS"), List.of((short) 1, "ID", "PK_ORDERS"));
        List<Object> id = List.of("INDEX33", "ID", (short) 1, false);
        List<Object> line = List.of("INDEX33", "LINE", (short) 2, false);
        List<Object> other = List.of("IDX_LINE", "LINE", (short) 1, true);

        List<IndexInfo> indexes = legacyIndexes(List.of(id, line, other), key);
        Assertions.assertEquals(List.of("INDEX33", "IDX_LINE"), indexes.stream().map(IndexInfo::getName).toList());
        Assertions.assertTrue(indexes.get(0).getIs_primary());
        Assertions.assertEquals("PK_ORDERS", indexes.get(0).getPrimary_key_constraint_name());
        Assertions.assertFalse(indexes.get(1).getIs_primary());

        indexes = legacyIndexes(List.of(other), key);
        Assertions.assertEquals(List.of("IDX_LINE", "PK_ORDERS"), indexes.stream().map(IndexInfo::getName).toList());
        Assertions.assertEquals(List.of("ID", "LINE"), indexes.get(1).getColumns());

        indexes = legacyIndexes(List.of(id, line), List.of());
        Assertions.assertFalse(indexes.get(0).getIs_primary());
    }

    @Test
    void legacyDamengRetriesPrimaryKeyMetadataWithTheConfiguredCatalog() throws ReflectiveOperationException {
        List<String> catalogs = new ArrayList<>();
        DamengAgent agent = legacyIndexAgent(List.of(List.of("INDEX33", "ID", (short) 1, false)), (method, args) -> {
            String catalog = (String) args[0];
            catalogs.add(catalog);
            List<List<Object>> rows = "orders_db".equals(catalog) ? List.of(List.of((short) 1, "ID", "PK_ORDERS")) : List.of();
            return namedResultSet(List.of("KEY_SEQ", "COLUMN_NAME", "PK_NAME"), rows);
        });
        Field configuredDatabase = AbstractJdbcAgent.class.getDeclaredField("configuredDatabase");
        configuredDatabase.setAccessible(true);
        configuredDatabase.set(agent, "orders_db");

        List<IndexInfo> indexes = agent.listIndexes("APP", "ORDERS");

        Assertions.assertEquals(Arrays.asList(null, "orders_db"), catalogs);
        Assertions.assertEquals("PK_ORDERS", indexes.getFirst().getPrimary_key_constraint_name());
    }

    @Test
    void legacyDamengKeepsIndexesWhenPrimaryKeyMetadataIsUnavailable() {
        DamengAgent agent = legacyIndexAgent(List.of(List.of("INDEX33", "ID", (short) 1, false)), (method, args) -> {
            throw new SQLFeatureNotSupportedException("Primary key metadata unavailable");
        });

        List<IndexInfo> indexes = agent.listIndexes("APP", "ORDERS");

        Assertions.assertEquals(List.of("INDEX33"), indexes.stream().map(IndexInfo::getName).toList());
        Assertions.assertFalse(indexes.getFirst().getIs_primary());
    }

    @Test
    void legacyDamengReportsConnectionErrorsFromPrimaryKeyMetadata() {
        SQLException failure = new SQLNonTransientConnectionException("connection closed");
        DamengAgent agent = legacyIndexAgent(List.of(List.of("INDEX33", "ID", (short) 1, false)), (method, args) -> {
            throw failure;
        });

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.listIndexes("APP", "ORDERS"));
        Assertions.assertSame(failure, error.getCause());
    }

    private static List<IndexInfo> legacyIndexes(List<List<Object>> indexes, List<List<Object>> key) {
        return legacyIndexAgent(indexes, (method, args) -> namedResultSet(List.of("KEY_SEQ", "COLUMN_NAME", "PK_NAME"), key))
            .listIndexes("APP", "ORDERS");
    }

    private static DamengAgent legacyIndexAgent(List<List<Object>> indexes, MethodHandler primaryKeys) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> switch (method.getName()) {
            case "getIndexInfo" -> namedResultSet(List.of("INDEX_NAME", "COLUMN_NAME", "ORDINAL_POSITION", "NON_UNIQUE"), indexes);
            case "getPrimaryKeys" -> primaryKeys.handle(method, args);
            default -> defaultValue(method.getReturnType());
        });
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? metadata : defaultValue(method.getReturnType())));
        setLegacyJdbcMetadata(agent, true);
        return agent;
    }

    private static ResultSet namedResultSet(List<String> columns, List<List<Object>> rows) {
        int[] row = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            if ("next".equals(method.getName())) return ++row[0] < rows.size();
            if (method.getName().startsWith("get") && args != null && args[0] instanceof String column) {
                return rows.get(row[0]).get(columns.indexOf(column));
            }
            return defaultValue(method.getReturnType());
        });
    }

    @Test
    void listDatabasesPrefersFullSchemaCatalogOverPrivilegeFilteredAllUsers() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, databaseListConnection(sqls, null, null));

        List<DatabaseInfo> databases = agent.listDatabases();

        Assertions.assertEquals(List.of("APP", "E2E_NORMAL", "SYSDBA"), databases.stream().map(DatabaseInfo::getName).toList());
        Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.get(0).contains("SYS.SYSOBJECTS"), sqls.get(0));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_USERS")), String.join("\n", sqls));
    }

    @Test
    void listDatabasesFallsBackToAllUsersWithoutSysObjectsPrivilege() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, databaseListConnection(sqls, "no SYS.SYSOBJECTS privilege", null));

        List<DatabaseInfo> databases = agent.listDatabases();

        // 无 SOI 角色的普通用户：ALL_USERS 受自主访问控制过滤，只能看到自己，按权限返回属正确行为。
        Assertions.assertEquals(List.of("E2E_NORMAL"), databases.stream().map(DatabaseInfo::getName).toList());
        Assertions.assertEquals(2, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.get(0).contains("SYS.SYSOBJECTS"), sqls.get(0));
        Assertions.assertTrue(sqls.get(1).contains("ALL_USERS"), sqls.get(1));
    }

    @Test
    void listDatabasesPreservesCatalogErrorWhenAllUsersFails() {
        DamengAgent agent = new DamengAgent();
        SQLException usersError = new SQLException("ALL_USERS query failed");
        TestSupport.setPrivateConnection(agent, databaseListConnection(new ArrayList<>(), "no SYS.SYSOBJECTS privilege", usersError));

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, agent::listDatabases);

        Assertions.assertEquals("no SYS.SYSOBJECTS privilege", error.getCause().getMessage());
        Assertions.assertEquals(1, error.getCause().getSuppressed().length);
        Assertions.assertSame(usersError, error.getCause().getSuppressed()[0]);
    }

    @Test
    void usesColumnCommentsMetadataQuery() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.getColumns("APP", "USERS");

        String columnsSql = JdbcMetadataSqlFake.statements.stream()
            .filter(sql -> sql.contains("ALL_TAB_COLUMNS"))
            .findFirst()
            .orElseThrow();
        Assertions.assertTrue(columnsSql.contains("LEFT JOIN ALL_COL_COMMENTS"), columnsSql);
        Assertions.assertTrue(columnsSql.contains("c.CHAR_USED"), columnsSql);
        Assertions.assertTrue(columnsSql.startsWith("SELECT /*+ PARALLEL(1) */"), columnsSql);
    }

    // #10221：dbx 在编辑器里的表没有选 schema 时，会以「不带 schema」的形态请求元数据
    // （oracle / oceanbase-oracle 同款约定）。DM 会按会话当前 schema 解析未限定名，所以
    // 这里必须先把空 schema 解析成当前 schema，否则会按 OWNER = '' 去查，列注释永远拿不到。
    @Test
    void resolvesBlankColumnSchemaFromTheSessionBeforeReadingComments() {
        DamengAgent agent = new DamengAgent();
        List<String> sessionQueries = new ArrayList<>();
        List<String> boundOwners = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sessionSchemaConnection("SYSDBA", sessionQueries, boundOwners));

        List<ColumnInfo> columns = agent.getColumns("", "USERS");

        Assertions.assertTrue(
            sessionQueries.stream().anyMatch(sql -> sql.contains("SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')")),
            sessionQueries.toString()
        );
        Assertions.assertTrue(boundOwners.contains("SYSDBA"), boundOwners.toString());
        Assertions.assertFalse(boundOwners.contains(""), boundOwners.toString());
        Assertions.assertEquals(1, columns.size());
        Assertions.assertEquals("id comment", columns.get(0).getComment());
    }

    @Test
    void resolvesBlankTableSchemaFromTheSessionBeforeListingTables() {
        DamengAgent agent = new DamengAgent();
        List<String> sessionQueries = new ArrayList<>();
        List<String> boundOwners = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sessionSchemaConnection("SYSDBA", sessionQueries, boundOwners));

        List<TableInfo> tables = agent.listTables("");

        Assertions.assertTrue(boundOwners.contains("SYSDBA"), boundOwners.toString());
        Assertions.assertFalse(boundOwners.contains(""), boundOwners.toString());
        Assertions.assertEquals(List.of("USERS"), tables.stream().map(TableInfo::getName).toList());
    }

    @Test
    void resolvesBlankSchemaToTheConnectedUserWhenTheSessionCannotReportIt() {
        DamengAgent agent = new DamengAgent();
        setConnectedUsername(agent, "DBXUSER");
        List<String> sessionQueries = new ArrayList<>();
        List<String> boundOwners = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sessionSchemaConnection(null, sessionQueries, boundOwners));

        List<ColumnInfo> columns = agent.getColumns("", "USERS");

        Assertions.assertTrue(boundOwners.contains("DBXUSER"), boundOwners.toString());
        Assertions.assertFalse(boundOwners.contains(""), boundOwners.toString());
        Assertions.assertEquals(1, columns.size());
        Assertions.assertEquals("id comment", columns.get(0).getComment());
    }

    @Test
    void keepsAnExplicitSchemaWithoutConsultingTheSession() {
        DamengAgent agent = new DamengAgent();
        List<String> sessionQueries = new ArrayList<>();
        List<String> boundOwners = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sessionSchemaConnection("SYSDBA", sessionQueries, boundOwners));

        agent.getColumns("APP", "USERS");

        Assertions.assertTrue(boundOwners.contains("APP"), boundOwners.toString());
        Assertions.assertTrue(sessionQueries.isEmpty(), sessionQueries.toString());
    }

    @Test
    void effectiveMetadataSchemaPrefersTheSessionSchemaThenTheConnectedUser() {
        Assertions.assertEquals("CURRENT_SCH", DamengAgent.effectiveMetadataSchema("CURRENT_SCH", "CONNECTED"));
        Assertions.assertEquals("CONNECTED", DamengAgent.effectiveMetadataSchema("", "CONNECTED"));
        Assertions.assertEquals("CONNECTED", DamengAgent.effectiveMetadataSchema("   ", "CONNECTED"));
        Assertions.assertEquals("CONNECTED", DamengAgent.effectiveMetadataSchema(null, "CONNECTED"));
        Assertions.assertEquals("", DamengAgent.effectiveMetadataSchema(null, null));
    }

    @Test
    void usesBoundedSystemCatalogForIndexMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("APP", "USERS");

        String indexesSql = JdbcMetadataSqlFake.statements.stream()
            .filter(sql -> sql.contains("SYS.SYSINDEXES"))
            .findFirst()
            .orElseThrow();
        Assertions.assertTrue(indexesSql.startsWith("SELECT /*+ PARALLEL(1) */"), indexesSql);
        Assertions.assertTrue(indexesSql.contains("schema_object.NAME = ?"), indexesSql);
        Assertions.assertTrue(indexesSql.contains("table_object.NAME = ?"), indexesSql);
        Assertions.assertTrue(indexesSql.contains("SF_COL_IS_IDX_KEY"), indexesSql);
        Assertions.assertTrue(indexesSql.contains("SF_GET_INDEX_KEY_SEQ"), indexesSql);
        Assertions.assertTrue(
            JdbcMetadataSqlFake.statements.stream().noneMatch(sql -> sql.contains("ALL_INDEXES")),
            String.join("\n", JdbcMetadataSqlFake.statements)
        );
    }

    @Test
    void identifiesUniqueConstraintBackingIndexesInIndexMetadataQuery() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("APP", "USERS");

        String indexesSql = JdbcMetadataSqlFake.statements.stream()
            .filter(sql -> sql.contains("SYS.SYSINDEXES") && sql.contains("SYS.SYSCONS"))
            .findFirst()
            .orElseThrow();
        Assertions.assertTrue(indexesSql.contains("constraint_metadata.TYPE$ IN ('P', 'U')"), indexesSql);
        Assertions.assertTrue(indexesSql.contains("AS CONSTRAINT_BACKED"), indexesSql);
        Assertions.assertTrue(
            indexesSql.contains("MAX(CASE WHEN constraint_metadata.TYPE$ = 'P' THEN 1 ELSE 0 END) AS IS_PK"),
            indexesSql
        );
    }

    @Test
    void marksOnlyConstraintBackedIndexesAsConstraintBacked() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, indexMetadataConnection(List.of(
            // UNIQUE constraint (虚索引) / standalone CREATE UNIQUE INDEX (实索引) / plain index.
            Arrays.asList("UX_USERS_EMAIL", "EMAIL", "Y", "0", "BT", "1", 0, " Index Owner ", null),
            Arrays.asList("UX_USERS_CODE", "CODE", "Y", "0", "BT", "0", 0, " Index Owner ", null),
            Arrays.asList("IDX_USERS_NAME", "NAME", "N", "0", "BT", "0", 0, " Index Owner ", null),
            Arrays.asList("PK_USERS", "ID", "Y", "1", "BT", "1", 4, " Index Owner ", "CONS134218764")
        )));

        List<IndexInfo> indexes = agent.listIndexes("APP", "USERS");

        Assertions.assertTrue(indexes.stream().allMatch(index -> " Index Owner ".equals(index.getOwner())));
        Assertions.assertNull(indexes.get(0).getPrimary_key_constraint_name());
        Assertions.assertEquals("CONS134218764", indexes.get(3).getPrimary_key_constraint_name());
        Assertions.assertEquals(
            List.of("UX_USERS_EMAIL", "UX_USERS_CODE", "IDX_USERS_NAME", "PK_USERS"),
            indexes.stream().map(IndexInfo::getName).toList()
        );
        Assertions.assertEquals(
            List.of(true, false, false, true),
            indexes.stream().map(IndexInfo::getConstraint_backed).toList()
        );
        Assertions.assertEquals(
            List.of(false, false, false, true),
            indexes.stream().map(IndexInfo::getIs_primary).toList()
        );
        Assertions.assertEquals(
            List.of(true, true, false, true),
            indexes.stream().map(IndexInfo::getIs_unique).toList()
        );
        Assertions.assertEquals(
            List.of("NORMAL", "NORMAL", "NORMAL", "NORMAL"),
            indexes.stream().map(IndexInfo::getIndex_type).toList()
        );
    }

    @Test
    void fallsBackToDictionaryViewsForIndexMetadataWithoutSystemCatalogAccess() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            sqls,
            "SYS.SYSINDEXES index_metadata",
            List.of(),
            new SQLException("no SYS index catalog privilege"),
            "FROM ALL_INDEXES i",
            List.of(
                Arrays.asList("IDX_USERS_NAME", "NAME", "NONUNIQUE", "0", "NORMAL", "0", " Index Owner ", null),
                Arrays.asList("INDEX33555548", "ID", "UNIQUE", "1", "NORMAL", "1", " Index Owner ", "CONS134218764")
            )
        ));

        List<IndexInfo> indexes = agent.listIndexes("APP", "USERS");

        Assertions.assertEquals(List.of("IDX_USERS_NAME", "INDEX33555548"), indexes.stream().map(IndexInfo::getName).toList());
        Assertions.assertEquals(" Index Owner ", indexes.get(0).getOwner());
        Assertions.assertEquals("CONS134218764", indexes.get(1).getPrimary_key_constraint_name());
        Assertions.assertTrue(indexOfSql(sqls, "SYS.SYSINDEXES") >= 0, String.join("\n", sqls));
        Assertions.assertTrue(
            indexOfSql(sqls, "ALL_INDEXES") > indexOfSql(sqls, "SYS.SYSINDEXES"),
            String.join("\n", sqls)
        );
    }

    @Test
    void acceptsEmptySystemIndexMetadataWithoutRunningExpensiveFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            sqls,
            "SYS.SYSINDEXES index_metadata",
            List.of(),
            null,
            "FROM ALL_INDEXES i",
            List.of(Arrays.asList("SHOULD_NOT_LOAD", "ID", "NONUNIQUE", "0", "NORMAL", "0"))
        ));

        Assertions.assertTrue(agent.listIndexes("APP", "USERS").isEmpty());
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_INDEXES")), String.join("\n", sqls));
    }

    @Test
    void usesBoundedSystemCatalogForForeignKeyMetadata() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            sqls,
            "SYS.SYSCONS foreign_key",
            List.of(
                List.of("FK_ORDER_CUSTOMER", "TENANT_ID", "CUSTOMERS", "TENANT_ID", "Crm", "CN", "Y"),
                List.of("FK_ORDER_CUSTOMER", "CUSTOMER_ID", "CUSTOMERS", "ID", "Crm", "CN", "Y")
            ),
            null,
            "FROM ALL_CONSTRAINTS c",
            List.of()
        ));

        List<ForeignKeyInfo> foreignKeys = agent.listForeignKeys("APP", "ORDERS");

        Assertions.assertEquals(List.of("TENANT_ID", "CUSTOMER_ID"), foreignKeys.stream().map(ForeignKeyInfo::getColumn).toList());
        Assertions.assertEquals(List.of("TENANT_ID", "ID"), foreignKeys.stream().map(ForeignKeyInfo::getRef_column).toList());
        String sql = sqls.get(0);
        Assertions.assertTrue(sql.contains("foreign_key.TABLEID = table_object.ID"), sql);
        Assertions.assertEquals("Crm", foreignKeys.get(0).getRef_schema());
        Assertions.assertEquals("SET NULL", foreignKeys.get(0).getOn_delete());
        Assertions.assertEquals("CASCADE", foreignKeys.get(1).getOn_update());
        Assertions.assertTrue(sql.contains("foreign_key.FACTION"), sql);
        Assertions.assertTrue(sql.contains("referenced_table.SCHID"), sql);
        Assertions.assertTrue(sql.contains("foreign_key.FINDEXID"), sql);
        Assertions.assertTrue(sql.contains("foreign_key.TYPE$ = 'F'"), sql);
        Assertions.assertTrue(sql.contains("SF_GET_INDEX_KEY_SEQ"), sql);
        Assertions.assertTrue(sql.contains("schema_object.NAME = ?"), sql);
        Assertions.assertTrue(sql.contains("table_object.NAME = ?"), sql);
        Assertions.assertTrue(sqls.stream().noneMatch(query -> query.contains("ALL_CONSTRAINTS")), String.join("\n", sqls));
    }

    @Test
    void preservesDamengForeignKeyRulesAndDoesNotGuessDisabledOrUnknownOnes() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            new ArrayList<>(), "SYS.SYSCONS foreign_key", List.of(
                List.of("FK_ONE", "K", "P", "ID", "APP", "D", "Y"),
                List.of("FK_TWO", "K", "P", "ID", "APP", " D", "Y"),
                List.of("FK_THREE", "K", "P", "ID", "APP", "XX", "Y"),
                List.of("FK_FOUR", "K", "P", "ID", "APP", "CC", "N")
            ), null, "FROM ALL_CONSTRAINTS c", List.of()
        ));
        List<ForeignKeyInfo> keys = agent.listForeignKeys("APP", "ORDERS");
        Assertions.assertEquals("SET DEFAULT", keys.get(0).getOn_update());
        Assertions.assertEquals("NO ACTION", keys.get(0).getOn_delete());
        Assertions.assertEquals("NO ACTION", keys.get(1).getOn_update());
        Assertions.assertEquals("SET DEFAULT", keys.get(1).getOn_delete());
        Assertions.assertNull(keys.get(2).getOn_update());
        Assertions.assertNull(keys.get(3).getOn_delete());
    }

    @Test
    void fallsBackToPositionMatchedDictionaryForeignKeysWithoutSystemCatalogAccess() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            sqls,
            "SYS.SYSCONS foreign_key",
            List.of(),
            new SQLException("no SYS constraint catalog privilege"),
            "FROM ALL_CONSTRAINTS c",
            List.of(List.of("FK_ORDER_CUSTOMER", "CUSTOMER_ID", "CUSTOMERS", "ID", "Crm"))
        ));

        List<ForeignKeyInfo> foreignKeys = agent.listForeignKeys("APP", "ORDERS");

        Assertions.assertEquals(1, foreignKeys.size());
        Assertions.assertEquals("FK_ORDER_CUSTOMER", foreignKeys.get(0).getName());
        Assertions.assertEquals("Crm", foreignKeys.get(0).getRef_schema());
        Assertions.assertNull(foreignKeys.get(0).getOn_update());
        int systemQuery = indexOfSql(sqls, "SYS.SYSCONS foreign_key");
        int fallbackQuery = indexOfSql(sqls, "ALL_CONSTRAINTS");
        Assertions.assertTrue(fallbackQuery > systemQuery, String.join("\n", sqls));
        Assertions.assertTrue(sqls.get(fallbackQuery).contains("cc.POSITION = rcc.POSITION"), sqls.get(fallbackQuery));
    }

    @Test
    void acceptsEmptySystemForeignKeysWithoutRunningExpensiveFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            sqls,
            "SYS.SYSCONS foreign_key",
            List.of(),
            null,
            "FROM ALL_CONSTRAINTS c",
            List.of(List.of("SHOULD_NOT_LOAD", "ID", "PARENT", "ID"))
        ));

        Assertions.assertTrue(agent.listForeignKeys("APP", "ORDERS").isEmpty());
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_CONSTRAINTS")), String.join("\n", sqls));
    }

    @Test
    void doesNotRetryForeignKeyCatalogAfterConnectionFailure() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            sqls,
            "SYS.SYSCONS foreign_key",
            List.of(),
            new SQLNonTransientConnectionException("connection lost"),
            "FROM ALL_CONSTRAINTS c",
            List.of()
        ));

        RuntimeException error = Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.listForeignKeys("APP", "ORDERS")
        );

        Assertions.assertEquals("connection lost", error.getCause().getMessage());
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_CONSTRAINTS")), String.join("\n", sqls));
    }

    @Test
    void readsTheTableListForACommentOnlyWhenTheTableIsNotListed() {
        List<List<Object>> withoutComment = List.of(java.util.Collections.singletonList(null));
        for (List<List<Object>> rows : List.of(withoutComment, List.<List<Object>>of(List.of("  ")))) {
            List<String> sqls = new ArrayList<>();
            DamengAgent agent = new DamengAgent();
            TestSupport.setPrivateConnection(agent, catalogFallbackConnection(sqls, "ALL_TAB_COMMENTS", rows, null, "-", List.of()));

            Assertions.assertNull(agent.getTableComment("APP", "ORDERS"));
            Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        }
        List<String> sqls = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(sqls, "ALL_TAB_COMMENTS", List.of(), null, "-", List.of()));
        try {
            agent.getTableComment("APP", "ORDERS");
        } catch (AssertionError unexpectedQuery) {
            // The fake knows only the first query.
        }
        Assertions.assertTrue(sqls.size() > 1);
    }

    @Test
    void usesTableCommentsMetadataQuery() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listTables("APP");

        String tablesSql = JdbcMetadataSqlFake.statements.stream()
            .filter(sql -> sql.contains("ALL_TAB_COMMENTS"))
            .findFirst()
            .orElseThrow();
        String allTablesSql = String.join("\n", JdbcMetadataSqlFake.statements);
        Assertions.assertTrue(tablesSql.contains("COMMENTS"), tablesSql);
        Assertions.assertTrue(allTablesSql.contains("ALL_OBJECTS"), allTablesSql);
        Assertions.assertTrue(allTablesSql.contains("SYS.SYSOBJECTS materialized_view"), allTablesSql);
        Assertions.assertFalse(allTablesSql.contains("ALL_MVIEWS"), allTablesSql);
        Assertions.assertFalse(tablesSql.contains("ALL_TABLES"), tablesSql);
        Assertions.assertFalse(tablesSql.contains("ALL_VIEWS"), tablesSql);
    }

    @Test
    void mapsTableCommentFromMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection());

        List<TableInfo> tables = agent.listTables("APP");

        Assertions.assertEquals(1, tables.size());
        Assertions.assertEquals("USERS", tables.get(0).getName());
        Assertions.assertEquals("用户示例表", tables.get(0).getComment());
    }

    @Test
    void keepsAdvancedCatalogTableListingWhenAvailable() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        int[] jdbcMetadataCalls = {0};
        TestSupport.setPrivateConnection(agent, advancedTableConnection(sqls, jdbcMetadataCalls));

        List<TableInfo> tables = agent.listTables("APP");

        Assertions.assertEquals(List.of("USERS"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals("用户示例表", tables.get(0).getComment());
        Assertions.assertEquals(0, jdbcMetadataCalls[0]);
        Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.get(0).contains("SYS.SYSOBJECTS materialized_view"), sqls.get(0));
    }

    @Test
    void checksEmptyCrossSchemaTableGroupThroughJdbcWithoutMixingOwners() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls,
            List.of(
                List.of("A", "TABLE", "APPXDATA", "other owner"),
                List.of("B", "TABLE", "app_data", "different case"),
                List.of("C", "VIEW", "APP_DATA", "view"),
                List.of("MTAB$_D", "TABLE", "APP_DATA", "internal"),
                List.of("VISIBLE", "TABLE", "APP_DATA", "visible")
            ),
            null, (SQLException) null
        ));
        setConnectedUsername(agent, "READER");
        String request = """
            {"id":1,"method":"list_tables","params":{"schema":"APP_DATA","object_types":["TABLE"],"limit":1}}
            """;
        JsonObject response = JsonParser.parseString(AgentRpcTestSupport.handleRequest(agent, request)).getAsJsonObject();

        Assertions.assertFalse(response.has("error"), response.toString());
        TableInfo[] tables = new Gson().fromJson(response.get("result"), TableInfo[].class);
        Assertions.assertEquals(1, tables.length);
        Assertions.assertEquals("VISIBLE", tables[0].getName());
        Assertions.assertEquals("visible", tables[0].getComment());
        Assertions.assertEquals(List.of("catalog=null,schema=APP\\_DATA,table=%,types=null"), calls);
    }

    @Test
    void keepsCrossSchemaTableFallbackForSearchLaterPagesAndUngroupedLists() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls,
            List.of(
                List.of("A", "TABLE", "OTHER", "hidden"),
                List.of("B", "TABLE", "APP", "first"),
                List.of("C", "TABLE", "APP", "target")
            ),
            null, (SQLException) null
        ));
        setConnectedUsername(agent, "READER");
        List<String> tables = List.of("TABLE");

        List<TableInfo> next = agent.listTables("APP", new MetadataListConstraints(null, 1, 1, tables));
        List<TableInfo> search = agent.listTables("APP", new MetadataListConstraints("target", 1, null, tables));
        List<TableInfo> simple = agent.listTables("APP");

        Assertions.assertEquals(List.of("C"), next.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("C"), search.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("B", "C"), simple.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(3, calls.size());
    }

    @Test
    void mergesJdbcOnlyTablesWithDictionaryViewsBeforeApplyingSearchAndPaging() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String sql = (String) args[0];
                if (sql.contains("FROM ALL_OBJECTS o") && !sql.contains("o.OBJECT_TYPE IN (?)")) {
                    return metadataStatement(List.of(List.of("Z_VIEW", "VIEW", "shared view")));
                }
                return metadataStatement(List.of());
            }
            if ("getMetaData".equals(method.getName())) {
                return jdbcTableMetadata(calls, List.of(
                    List.of("OTHER_TABLE", "TABLE", "OTHER", "wrong owner"),
                    List.of("JDBC_VIEW", "VIEW", "APP", "not a table"),
                    List.of("Z_VIEW", "TABLE", "APP", "prefer dictionary type"),
                    List.of("A_TABLE", "TABLE", "APP", "shared table")
                ), null);
            }
            return defaultValue(method.getReturnType());
        }));
        setConnectedUsername(agent, "READER");

        List<TableInfo> simple = agent.listTables("APP");
        List<TableInfo> first = agent.listTables("APP", new MetadataListConstraints(null, 1, null, null));
        List<TableInfo> next = agent.listTables("APP", new MetadataListConstraints(null, 1, 1, null));
        List<TableInfo> search = agent.listTables("APP", new MetadataListConstraints("shared table", 1, null, null));

        Assertions.assertEquals(List.of("A_TABLE", "Z_VIEW"), simple.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("TABLE", "VIEW"), simple.stream().map(TableInfo::getTable_type).toList());
        Assertions.assertEquals(List.of("A_TABLE"), first.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("Z_VIEW"), next.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("A_TABLE"), search.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(4, calls.size());
    }

    @Test
    void doesNotScanJdbcWhenOnlyTheFilteredDictionaryResultIsEmpty() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        int[] calls = {0};
        TestSupport.setPrivateConnection(agent, advancedTableConnection(sqls, calls));
        setConnectedUsername(agent, "READER");

        List<TableInfo> result = agent.listTables("APP", new MetadataListConstraints("missing", 10, null, List.of("TABLE")));

        Assertions.assertTrue(result.isEmpty());
        Assertions.assertEquals(0, calls[0]);
        Assertions.assertEquals(2, sqls.size());
        Assertions.assertTrue(sqls.get(1).contains("LIMIT ?"));
        Assertions.assertFalse(sqls.get(1).contains("UPPER(o.OBJECT_NAME)"));
    }

    @Test
    void avoidsExtraMetadataReadsForOwnSchemaAndOtherObjectGroups() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls, List.of(), null, (SQLException) null
        ));
        setConnectedUsername(agent, "READER");
        List<String> tables = List.of("TABLE");

        Assertions.assertTrue(agent.listTables("READER", tables).isEmpty());
        Assertions.assertTrue(agent.listTables("APP", new MetadataListConstraints(null, null, null, tables, true)).isEmpty());
        Assertions.assertTrue(agent.listTables("APP", List.of("VIEW")).isEmpty());
        Assertions.assertTrue(calls.isEmpty(), calls.toString());
    }

    @Test
    void propagatesEmptyTableGroupJdbcFailureWithoutRetryingWithALooserOwnerScope() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        SQLException failure = new SQLException("no ALL_OBJECTS privilege");
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls, List.of(), failure, (SQLException) null
        ));
        setConnectedUsername(agent, "READER");

        RuntimeException error = Assertions.assertThrows(RuntimeException.class,
            () -> agent.listTables("APP", List.of("TABLE")));

        Assertions.assertSame(failure, error.getCause());
        Assertions.assertEquals(1, calls.size());
    }

    @Test
    void fallsBackToJdbcMetadataForRestrictedSchemaTables() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(
                List.of("VIEW_B", "VIEW", "view comment"),
                List.of("TABLE_A", "TABLE", "table comment"),
                List.of("MV_C", "MATERIALIZED VIEW", "mv comment"),
                List.of("APP_PROC", "PROCEDURE", "procedure comment"),
                List.of("MTAB$_INTERNAL", "TABLE", "internal table")
            ),
            null,
            "没有[SYS.ALL_OBJECTS]对象的查询权限"
        ));
        setConnectedUsername(agent, "APP_DATA%2026");

        List<TableInfo> tables = agent.listTables("APP_DATA%2026");

        Assertions.assertEquals(List.of("MV_C", "TABLE_A", "VIEW_B"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("MATERIALIZED_VIEW", "TABLE", "VIEW"), tables.stream().map(TableInfo::getTable_type).toList());
        Assertions.assertEquals(List.of("mv comment", "table comment", "view comment"), tables.stream().map(TableInfo::getComment).toList());
        Assertions.assertEquals(5, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream()
            .filter(sql -> !sql.contains("FROM DBA_OBJECTS"))
            .allMatch(sql -> sql.contains("ALL_OBJECTS")), String.join("\n", sqls));
        Assertions.assertEquals(List.of("catalog=null,schema=APP\\_DATA\\%2026,table=%,types=null"), jdbcMetadataCalls);
    }

    @Test
    void fallsBackImmediatelyWhenAllObjectsContainsInvalidDatetimeMetadata() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(
                List.of("VIEW_B", "VIEW", "view comment"),
                List.of("TABLE_A", "TABLE", "table comment"),
                List.of("MTAB$_INTERNAL", "TABLE", "internal table")
            ),
            null,
            new SQLException("非法的时间日期类型数据", "22015", -6118)
        ));
        MetadataListConstraints constraints = new MetadataListConstraints(null, 20, null, List.of("TABLE"));

        List<TableInfo> tables = agent.listTables("APP", constraints);

        Assertions.assertEquals(List.of("TABLE_A"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        Assertions.assertEquals(List.of("catalog=null,schema=APP,table=%,types=null"), jdbcMetadataCalls);
    }

    @Test
    void returnsEmptyWhenRestrictedSchemaJdbcMetadataHasNoTables() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(),
            new ArrayList<>(),
            List.of(),
            null,
            "no SYS.ALL_OBJECTS privilege"
        ));

        Assertions.assertTrue(agent.listTables("APP").isEmpty());
    }

    @Test
    void doesNotFallbackForNonPermissionTableMetadataErrors() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(),
            null,
            "ALL_OBJECTS metadata query timed out"
        ));

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.listTables("APP"));

        Assertions.assertEquals("ALL_OBJECTS metadata query timed out", error.getCause().getMessage());
        Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(jdbcMetadataCalls.isEmpty(), jdbcMetadataCalls.toString());
    }

    @Test
    void propagatesJdbcMetadataFallbackErrors() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(),
            new ArrayList<>(),
            List.of(),
            new SQLException("JDBC metadata getTables failed"),
            "没有[SYS.ALL_OBJECTS]对象的查询权限"
        ));

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.listTables("APP"));

        Assertions.assertEquals("JDBC metadata getTables failed", error.getCause().getMessage());
        Assertions.assertEquals(1, error.getSuppressed().length);
    }

    @Test
    void fallsBackToJdbcMetadataWhenAllObjectsViewIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(
                List.of("TABLE_A", "TABLE", "table comment"),
                List.of("VIEW_B", "VIEW", "view comment")
            ),
            null,
            new SQLException("第7 行附近出现错误:\n无效的表或视图名[ALL_OBJECTS]", "22000", -2106)
        ));

        List<TableInfo> tables = agent.listTables("APP");

        Assertions.assertEquals(List.of("TABLE_A", "VIEW_B"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertTrue(sqls.size() >= 2, String.join("\n", sqls));
        Assertions.assertEquals(
            List.of("catalog=null,schema=APP,table=%,types=null"),
            jdbcMetadataCalls
        );
    }

    @Test
    void fallsBackToJdbcMetadataObjectsWhenAllObjectsViewIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(List.of("TABLE_A", "TABLE", "table comment")),
            null,
            new SQLException("第7 行附近出现错误:\n无效的表或视图名[ALL_OBJECTS]", "22000", -2106)
        ));

        List<ObjectInfo> objects = agent.listObjects("APP");

        Assertions.assertEquals(List.of("TABLE_A"), objects.stream().map(ObjectInfo::getName).toList());
        Assertions.assertTrue(sqls.size() >= 2, String.join("\n", sqls));
        Assertions.assertEquals(
            List.of("catalog=null,schema=APP,table=%,types=null"),
            jdbcMetadataCalls
        );
    }

    @Test
    void exactIdentityObjectListingStillThrowsWhenAllObjectsViewIsMissing() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(),
            new ArrayList<>(),
            List.of(),
            null,
            new SQLException("第7 行附近出现错误:\n无效的表或视图名[ALL_OBJECTS]", "22000", -2106)
        ));

        RuntimeException error = Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.listObjects(
                "APP",
                new MetadataListConstraints("TABLE_A", 1, 0, List.of("TABLE")),
                MetadataReadOptions.EXACT
            )
        );

        Assertions.assertTrue(
            String.valueOf(error.getCause() == null ? "" : error.getCause().getMessage()).contains("ALL_OBJECTS")
                || String.valueOf(error.getMessage()).contains("ALL_OBJECTS"),
            String.valueOf(error)
        );
    }

    @Test
    void mapsTableCommentToObjectMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection());

        List<ObjectInfo> objects = agent.listObjects("APP");

        Assertions.assertEquals(1, objects.size());
        Assertions.assertEquals("USERS", objects.get(0).getName());
        Assertions.assertEquals("用户示例表", objects.get(0).getComment());
    }

    @Test
    void mapsDamengViewValidityFromDbaObjectsAndBindsSchema() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> validityParams = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, viewValidityConnection(
            sqls,
            validityParams,
            List.of(
                List.of("APP", "VALID_VIEW", "VIEW", "VALID"),
                List.of("APP", "INVALID_VIEW", "VIEW", "INVALID")
            ),
            null
        ));

        List<ObjectInfo> objects = agent.listObjects("APP");

        Assertions.assertEquals(Boolean.TRUE, objects.stream()
            .filter(object -> "VALID_VIEW".equals(object.getName()))
            .findFirst().orElseThrow().getValid());
        Assertions.assertEquals(Boolean.FALSE, objects.stream()
            .filter(object -> "INVALID_VIEW".equals(object.getName()))
            .findFirst().orElseThrow().getValid());
        String validitySql = sqls.stream()
            .filter(sql -> sql.contains("FROM DBA_OBJECTS"))
            .findFirst()
            .orElseThrow();
        Assertions.assertTrue(validitySql.contains("SELECT OWNER, OBJECT_NAME, OBJECT_TYPE, STATUS"), validitySql);
        Assertions.assertTrue(validitySql.contains("OBJECT_TYPE = 'VIEW'"), validitySql);
        Assertions.assertTrue(validitySql.contains("OWNER = ?"), validitySql);
        Assertions.assertEquals(List.of("APP", "VALID_VIEW", "INVALID_VIEW"), validityParams);
    }

    @Test
    void mapsDamengViewValidityThroughPagedListTablesResults() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> validityParams = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, viewValidityConnection(
            sqls,
            validityParams,
            List.of(
                List.of("APP", "VALID_VIEW", "VIEW", "VALID"),
                List.of("APP", "INVALID_VIEW", "VIEW", "INVALID")
            ),
            null,
            List.of(List.of("INVALID_VIEW", "VIEW", "invalid view"))
        ));

        List<TableInfo> tables = agent.listTables("APP", new MetadataListConstraints(null, 1, 1, List.of("VIEW")));

        Assertions.assertEquals(1, tables.size());
        Assertions.assertEquals("INVALID_VIEW", tables.get(0).getName());
        Assertions.assertEquals(Boolean.FALSE, tables.get(0).getValid());
        Assertions.assertEquals(List.of("APP", "INVALID_VIEW"), validityParams);
    }

    @Test
    void mapsDamengViewValidityThroughJdbcListTablesFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> validityParams = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, viewValidityJdbcFallbackConnection(
            sqls,
            validityParams,
            List.of(List.of("APP", "VIEW_B", "VIEW", "INVALID"))
        ));
        setLegacyJdbcMetadata(agent, true);

        List<TableInfo> tables = agent.listTables("APP");

        Assertions.assertEquals(List.of("TABLE_A", "VIEW_B"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(Boolean.FALSE, tables.stream()
            .filter(table -> "VIEW_B".equals(table.getName()))
            .findFirst().orElseThrow().getValid());
        Assertions.assertNull(tables.stream()
            .filter(table -> "TABLE_A".equals(table.getName()))
            .findFirst().orElseThrow().getValid());
        Assertions.assertEquals(List.of("APP", "VIEW_B"), validityParams);
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM DBA_OBJECTS")), sqls.toString());
    }

    @Test
    void doesNotQueryOrAttachValidityToNonViewObjects() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection("id comment", null, true, List.of(), sqls));

        List<ObjectInfo> objects = agent.listObjects("APP");

        Assertions.assertTrue(objects.stream().allMatch(object -> object.getValid() == null), objects.toString());
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("FROM DBA_OBJECTS")), String.join("\n", sqls));
    }

    @Test
    void keepsViewObjectsWithUnknownValidityWhenStatusQueryFails() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, viewValidityConnection(
            sqls,
            new ArrayList<>(),
            List.of(),
            new SQLException("DBA_OBJECTS permission denied")
        ));

        List<ObjectInfo> objects = agent.listObjects("APP");

        Assertions.assertEquals(2, objects.size());
        Assertions.assertTrue(objects.stream().allMatch(object -> object.getValid() == null), objects.toString());
        List<TableInfo> tables = agent.listTables("APP");
        Assertions.assertEquals(2, tables.size());
        Assertions.assertTrue(tables.stream().allMatch(table -> table.getValid() == null));
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM DBA_OBJECTS")), String.join("\n", sqls));
    }

    @Test
    void scopesTableViewValidityToSuccessivePagesAndSearches() {
        assertViewValidityPageAndSearchIsolation(true);
    }

    @Test
    void scopesObjectViewValidityToSuccessivePagesAndSearches() {
        assertViewValidityPageAndSearchIsolation(false);
    }

    private void assertViewValidityPageAndSearchIsolation(boolean listTables) {
        ScopedViewValidityFixture fixture = new ScopedViewValidityFixture();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, fixture.connection());
        String owner = "App'Owner";
        List<String> names = List.of("PAGE_A", "PAGE_B", "Mixed'View");
        for (int page = 0; page < names.size(); page++) {
            String name = names.get(page);
            fixture.rows.clear();
            fixture.rows.add(List.of(name, "VIEW", "view comment"));
            fixture.statusRows.add(List.of(owner, name, "VIEW", "INVALID"));
            String search = page == 2 ? "Mixed'" : null;
            if (search != null) {
                fixture.rows.add(List.of("UNMATCHED_VIEW", "VIEW", "not requested"));
                fixture.rows.add(List.of("Mixed'Table", "TABLE", "not a view"));
            }
            MetadataListConstraints constraints = new MetadataListConstraints(search, 1, search == null ? page : 0, List.of("VIEW"));
            if (listTables) {
                List<TableInfo> tables = agent.listTables(owner, constraints);
                Assertions.assertEquals(List.of(name), tables.stream().map(TableInfo::getName).toList());
                Assertions.assertEquals(Boolean.FALSE, tables.get(0).getValid());
            } else {
                List<ObjectInfo> objects = agent.listObjects(owner, constraints);
                Assertions.assertEquals(List.of(name), objects.stream().map(ObjectInfo::getName).toList());
                Assertions.assertEquals(Boolean.FALSE, objects.get(0).getValid());
            }
            Assertions.assertEquals(List.of(owner, name), fixture.requests.get(page));
        }
        Assertions.assertEquals(3, fixture.requests.size());
    }

    @Test
    void scopesRawFallbackViewValidityAfterPaging() {
        ScopedViewValidityFixture fixture = new ScopedViewValidityFixture();
        fixture.rawFallback = true;
        fixture.rows.addAll(List.of(
            List.of("VIEW_A", "VIEW", "first"),
            List.of("VIEW_B", "VIEW", "second"),
            List.of("VIEW_C", "VIEW", "third")
        ));
        fixture.statusRows.add(List.of("APP", "VIEW_B", "VIEW", "VALID"));
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, fixture.connection());

        List<ObjectInfo> objects = agent.listObjects("APP", new MetadataListConstraints(null, 1, 1, List.of("VIEW")));

        Assertions.assertEquals(List.of("VIEW_B"), objects.stream().map(ObjectInfo::getName).toList());
        Assertions.assertEquals(Boolean.TRUE, objects.get(0).getValid());
        Assertions.assertEquals(List.of(List.of("APP", "VIEW_B")), fixture.requests);
        List<TableInfo> tables = agent.listTables("APP", new MetadataListConstraints(null, 1, 1, List.of("VIEW")));
        Assertions.assertEquals(List.of("VIEW_B"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(Boolean.TRUE, tables.get(0).getValid());
        Assertions.assertEquals(List.of(List.of("APP", "VIEW_B"), List.of("APP", "VIEW_B")), fixture.requests);
    }

    @Test
    void scopesJdbcFallbackObjectValidityAfterFilteringAndPaging() {
        DamengAgent agent = new DamengAgent();
        List<String> params = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, viewValidityJdbcFallbackConnection(
            new ArrayList<>(), params, List.of(List.of("APP", "VIEW_B", "VIEW", "VALID"))
        ));
        setLegacyJdbcMetadata(agent, true);

        List<ObjectInfo> objects = agent.listObjects("APP", new MetadataListConstraints("VIEW", 1, 0, List.of("VIEW")));

        Assertions.assertEquals(List.of("VIEW_B"), objects.stream().map(ObjectInfo::getName).toList());
        Assertions.assertEquals(Boolean.TRUE, objects.get(0).getValid());
        Assertions.assertTrue(agent.listObjects("APP", new MetadataListConstraints("VIEW", 1, 1, List.of("VIEW"))).isEmpty());
        Assertions.assertEquals(List.of("APP", "VIEW_B"), params);
    }

    @Test
    void skipsValidityQueriesForEmptyPagesAndNonViewResults() {
        ScopedViewValidityFixture fixture = new ScopedViewValidityFixture();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, fixture.connection());

        Assertions.assertTrue(agent.listTables("APP").isEmpty());
        Assertions.assertTrue(agent.listObjects("APP").isEmpty());
        fixture.rows.addAll(List.of(
            List.of("TABLE_A", "TABLE", "table"),
            List.of("MV_A", "MATERIALIZED_VIEW", "materialized view")
        ));
        Assertions.assertEquals(2, agent.listTables("APP").size());
        Assertions.assertTrue(agent.listObjects("APP").stream().allMatch(object -> object.getValid() == null));
        Assertions.assertTrue(fixture.requests.isEmpty());
    }

    @Test
    void preservesUnknownStatusesAndExactViewNames() {
        ScopedViewValidityFixture fixture = new ScopedViewValidityFixture();
        for (String name : List.of("MixedView", "MIXEDVIEW", "NULL_STATUS", "UNKNOWN_STATUS", "MISSING_STATUS")) {
            fixture.rows.add(List.of(name, "VIEW", "view"));
        }
        fixture.statusRows.addAll(List.of(
            List.of("APP", "MixedView", "VIEW", " valid "),
            List.of("APP", "MIXEDVIEW", "VIEW", "invalid"),
            Arrays.asList("APP", "NULL_STATUS", "VIEW", null),
            List.of("APP", "UNKNOWN_STATUS", "VIEW", "UNRECOGNIZED")
        ));
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, fixture.connection());

        Assertions.assertEquals(Arrays.asList(true, false, null, null, null),
            agent.listTables("APP").stream().map(TableInfo::getValid).toList());
        Assertions.assertEquals(Arrays.asList(true, false, null, null, null),
            agent.listObjects("APP").stream().map(ObjectInfo::getValid).toList());
    }

    @Test
    void deduplicatesAndBatchesViewValidityNames() {
        assertBatchedViewValidity(-1);
    }

    @Test
    void keepsFailedBatchUnknownAndContinuesOtherValidityBatches() {
        assertBatchedViewValidity(1);
    }

    private void assertBatchedViewValidity(int failedBatch) {
        ScopedViewValidityFixture fixture = new ScopedViewValidityFixture();
        fixture.failedBatch = failedBatch;
        List<String> names = new ArrayList<>();
        for (int index = 0; index < 1001; index++) {
            String name = "VIEW_" + index;
            names.add(name);
            fixture.rows.add(List.of(name, "VIEW", "view"));
            fixture.statusRows.add(List.of("APP", name, "VIEW", "VALID"));
        }
        fixture.rows.add(fixture.rows.get(0));
        fixture.rows.add(List.of("TABLE_A", "TABLE", "table"));
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, fixture.connection());

        List<TableInfo> tables = agent.listTables("APP");

        Assertions.assertEquals(1003, tables.size());
        Assertions.assertEquals(List.of(501, 501, 2), fixture.requests.stream().map(List::size).toList());
        Assertions.assertEquals(names, fixture.requests.stream().flatMap(params -> params.stream().skip(1)).toList());
        for (int index = 0; index < 1001; index++) {
            Assertions.assertEquals(index / 500 == failedBatch ? null : Boolean.TRUE, tables.get(index).getValid());
        }
        Assertions.assertEquals(Boolean.TRUE, tables.get(1001).getValid());
        Assertions.assertNull(tables.get(1002).getValid());
    }

    @Test
    void reloadsValidityAfterStatusChangesInsteadOfCaching() {
        ScopedViewValidityFixture fixture = new ScopedViewValidityFixture();
        fixture.rows.add(List.of("VIEW_A", "VIEW", "view"));
        fixture.statusRows.add(List.of("APP", "VIEW_A", "VIEW", "INVALID"));
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, fixture.connection());

        Assertions.assertEquals(Boolean.FALSE, agent.listObjects("APP").get(0).getValid());
        fixture.statusRows.set(0, List.of("APP", "VIEW_A", "VIEW", "VALID"));
        Assertions.assertEquals(Boolean.TRUE, agent.listObjects("APP").get(0).getValid());
        Assertions.assertEquals(List.of(List.of("APP", "VIEW_A"), List.of("APP", "VIEW_A")), fixture.requests);
    }

    @Test
    void queriesSequencesAndPackagesWhenRequested() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listObjects(
            "APP",
            new MetadataListConstraints(null, 20, null, List.of("SEQUENCE", "PACKAGE", "PACKAGE_BODY"))
        );

        String objectsSql = JdbcMetadataSqlFake.statements.stream()
            .filter(sql -> sql.contains("FROM ALL_OBJECTS o"))
            .findFirst()
            .orElseThrow();
        Assertions.assertTrue(objectsSql.contains("o.OBJECT_TYPE IN (?, ?, ?)"), objectsSql);
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:2=SEQUENCE"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:3=PACKAGE"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:4=PACKAGE BODY"));
    }

    @Test
    void fallsBackToJdbcMetadataForRestrictedSchemaObjects() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(
                List.of("VIEW_B", "VIEW", "view comment"),
                List.of("TABLE_A", "TABLE", "table comment"),
                List.of("MV_C", "MATERIALIZED VIEW", "mv comment"),
                List.of("APP_PROC", "PROCEDURE", "procedure comment"),
                List.of("MTAB$_INTERNAL", "TABLE", "internal table")
            ),
            null,
            "没有[SYS.ALL_OBJECTS]对象的查询权限"
        ));
        setConnectedUsername(agent, "APP_DATA%2026");

        List<ObjectInfo> objects = agent.listObjects("APP_DATA%2026");

        Assertions.assertEquals(List.of("MV_C", "TABLE_A", "VIEW_B"), objects.stream().map(ObjectInfo::getName).toList());
        Assertions.assertEquals(List.of("MATERIALIZED_VIEW", "TABLE", "VIEW"), objects.stream().map(ObjectInfo::getObject_type).toList());
        Assertions.assertEquals(List.of("APP_DATA%2026", "APP_DATA%2026", "APP_DATA%2026"), objects.stream().map(ObjectInfo::getSchema).toList());
        Assertions.assertEquals(List.of("mv comment", "table comment", "view comment"), objects.stream().map(ObjectInfo::getComment).toList());
        Assertions.assertEquals(5, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream()
            .filter(sql -> !sql.contains("FROM DBA_OBJECTS"))
            .allMatch(sql -> sql.contains("ALL_OBJECTS")), String.join("\n", sqls));
        Assertions.assertEquals(List.of("catalog=null,schema=APP\\_DATA\\%2026,table=%,types=null"), jdbcMetadataCalls);
    }

    @Test
    void restrictedSchemaBrowserFallsBackToTablesForExactTriggerDiscovery() {
        assertSchemaBrowserFallback(new SQLException("没有[SYS.ALL_OBJECTS]对象的查询权限", "28000", -5504));
    }

    @Test
    void schemaBrowserFallsBackToTablesWhenAllObjectsViewIsMissing() {
        assertSchemaBrowserFallback(missingCatalogViewError("ALL_OBJECTS"));
    }

    private static void assertSchemaBrowserFallback(SQLException catalogError) {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls,
            List.of(
                List.of("A", "TABLE", "APPXDATA", "other owner"),
                List.of("B", "TABLE", "APP_DATA", "visible"),
                List.of("C", "TRIGGER", "APP_DATA", "not a JDBC table")
            ),
            null, catalogError
        ));
        String request = """
            {"id":1,"method":"list_objects","params":{"schema":"APP_DATA","identity_mode":"exact",
             "object_types":["TABLE","VIEW","MATERIALIZED_VIEW","PROCEDURE","FUNCTION","TRIGGER",
                             "SEQUENCE","PACKAGE","PACKAGE_BODY","TYPE","TYPE_BODY"]}}
            """;
        JsonObject response = JsonParser.parseString(AgentRpcTestSupport.handleRequest(agent, request)).getAsJsonObject();
        Assertions.assertFalse(response.has("error"), response.toString());
        ObjectInfo[] objects = new Gson().fromJson(response.get("result"), ObjectInfo[].class);
        Assertions.assertEquals(1, objects.length);
        Assertions.assertEquals("B", objects[0].getName());
        Assertions.assertEquals("APP_DATA", objects[0].getSchema());
        Assertions.assertEquals("TABLE", objects[0].getObject_type());
        Assertions.assertEquals("visible", objects[0].getComment());
        Assertions.assertEquals(List.of("catalog=null,schema=APP\\_DATA,table=%,types=null"), calls);
    }

    @Test
    void restrictedExactDiscoveryFiltersOwnerBeforePaging() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls,
            List.of(
                List.of("A", "TABLE", "app", "keep"),
                List.of("B", "TABLE", "APP", "skip"),
                List.of("C", "TABLE", "APP", "keep"),
                List.of("D", "TABLE", "APP", "keep")
            ),
            null, "没有[ALL_OBJECTS]对象的查询权限"
        ));
        List<ObjectInfo> page = agent.listObjects("APP",
            new MetadataListConstraints("keep", 1, 1, List.of("TABLE", "TRIGGER")), MetadataReadOptions.EXACT);
        Assertions.assertEquals(List.of("D"), page.stream().map(ObjectInfo::getName).toList());
    }

    @Test
    void restrictedExactReadsOutsideMixedTriggerDiscoveryStillRequireDictionary() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls, List.of(), null, "没有[ALL_OBJECTS]对象的查询权限"
        ));
        for (List<String> types : List.of(List.of("TRIGGER"), List.of("TABLE"), List.of("TRIGGER", "PROCEDURE"),
                List.of("TABLE", "TRIGGER", "INDEX"))) {
            Assertions.assertThrows(RuntimeException.class, () -> agent.listObjects("APP",
                new MetadataListConstraints(null, null, null, types), MetadataReadOptions.EXACT));
        }
        Assertions.assertTrue(calls.isEmpty());
    }

    @Test
    void exactMixedDiscoveryDoesNotFallbackForMissingUserTable() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        SQLException missingTable = missingCatalogViewError("APP.ORDERS");
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(new ArrayList<>(), calls, List.of(), null, missingTable));
        MetadataListConstraints mixed = new MetadataListConstraints(null, null, null, List.of("TABLE", "TRIGGER"));
        Assertions.assertSame(missingTable, Assertions.assertThrows(RuntimeException.class,
            () -> agent.listObjects("APP", mixed, MetadataReadOptions.EXACT)).getCause());
        Assertions.assertTrue(calls.isEmpty());
    }

    @Test
    void exactMixedDiscoveryDoesNotHideTimeoutOrJdbcFailure() {
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        MetadataListConstraints mixed = new MetadataListConstraints(null, null, null, List.of("TABLE", "TRIGGER"));
        SQLException timeout = new SQLException("ALL_OBJECTS timed out", "HYT00");
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(new ArrayList<>(), calls, List.of(), null, timeout));
        Assertions.assertSame(timeout, Assertions.assertThrows(RuntimeException.class,
            () -> agent.listObjects("APP", mixed, MetadataReadOptions.EXACT)).getCause());
        Assertions.assertTrue(calls.isEmpty());

        SQLException failure = new SQLException("getTables failed");
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(), calls, List.of(), failure, "没有[ALL_OBJECTS]对象的查询权限"
        ));
        RuntimeException error = Assertions.assertThrows(RuntimeException.class,
            () -> agent.listObjects("APP", mixed, MetadataReadOptions.EXACT));
        Assertions.assertSame(failure, error.getCause());
        Assertions.assertEquals(1, error.getSuppressed().length);
    }

    @Test
    void appliesConstraintsToRestrictedSchemaObjectFallback() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(),
            new ArrayList<>(),
            List.of(
                List.of("VIEW_B", "VIEW", "keep view"),
                List.of("TABLE_A", "TABLE", "keep table"),
                List.of("TABLE_Z", "TABLE", "other"),
                List.of("MV_C", "MATERIALIZED VIEW", "keep materialized view")
            ),
            null,
            "no SYS.ALL_OBJECTS privilege"
        ));
        MetadataListConstraints constraints = new MetadataListConstraints(
            "keep",
            1,
            1,
            List.of("TABLE", "VIEW")
        );

        List<ObjectInfo> objects = agent.listObjects("APP", constraints);

        Assertions.assertEquals(1, objects.size());
        Assertions.assertEquals("VIEW_B", objects.get(0).getName());
        Assertions.assertEquals("VIEW", objects.get(0).getObject_type());
        Assertions.assertEquals("keep view", objects.get(0).getComment());
    }

    @Test
    void doesNotFallbackForNonPermissionObjectMetadataErrors() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            List.of(),
            null,
            "ALL_OBJECTS metadata query timed out"
        ));

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.listObjects("APP"));

        Assertions.assertEquals("ALL_OBJECTS metadata query timed out", error.getCause().getMessage());
        Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(jdbcMetadataCalls.isEmpty(), jdbcMetadataCalls.toString());
    }

    @Test
    void propagatesJdbcMetadataObjectFallbackErrors() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedTableConnection(
            new ArrayList<>(),
            new ArrayList<>(),
            List.of(),
            new SQLException("JDBC metadata getTables failed"),
            "没有[SYS.ALL_OBJECTS]对象的查询权限"
        ));

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.listObjects("APP"));

        Assertions.assertEquals("JDBC metadata getTables failed", error.getCause().getMessage());
        Assertions.assertEquals(1, error.getSuppressed().length);
    }

    @Test
    void listSchemasIncludesSchemaObjectsWithoutChildren() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection("id comment", null, false, List.of(), sqls, ""));

        List<String> schemas = agent.listSchemas();

        Assertions.assertEquals(List.of("APP", "EMPTY_SCHEMA", "SYSDBA"), schemas);
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SYS.SYSOBJECTS") && sql.contains("TYPE$ = 'SCH'")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_USERS")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_OBJECTS")), String.join("\n", sqls));
    }

    @Test
    void listSchemasLeavesSysdbaAvailableForFrontendFiltering() {
        DamengAgent agent = new DamengAgent();
        List<String> params = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, schemaConnection(params));

        List<String> schemas = agent.listSchemas();

        Assertions.assertEquals(List.of("APP", "SYSDBA"), schemas);
        Assertions.assertTrue(params.isEmpty(), params.toString());
    }

    @Test
    void listSchemasFallsBackToJdbcMetadataWithoutSysObjectsPrivilege() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> jdbcMetadataCalls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedSchemaConnection(sqls, jdbcMetadataCalls, null));

        List<String> schemas = agent.listSchemas();

        Assertions.assertEquals(List.of("APP", "REPORTING", "REPORTING_ARCHIVE", "SYSDBA"), schemas);
        Assertions.assertEquals(1, sqls.size(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.get(0).contains("SYS.SYSOBJECTS"), sqls.get(0));
        Assertions.assertEquals(List.of("getSchemas"), jdbcMetadataCalls);
    }

    @Test
    void listSchemasPreservesCatalogErrorWhenJdbcMetadataFails() {
        DamengAgent agent = new DamengAgent();
        SQLException metadataError = new SQLException("JDBC metadata getSchemas failed");
        TestSupport.setPrivateConnection(agent, restrictedSchemaConnection(new ArrayList<>(), new ArrayList<>(), metadataError));

        RuntimeException error = Assertions.assertThrows(RuntimeException.class, agent::listSchemas);

        Assertions.assertEquals("no SYS.SYSOBJECTS privilege", error.getCause().getMessage());
        Assertions.assertEquals(1, error.getCause().getSuppressed().length);
        Assertions.assertSame(metadataError, error.getCause().getSuppressed()[0]);
    }

    @Test
    void mapsMaterializedViewsFromMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection("id comment", null, true));

        List<TableInfo> tables = agent.listTables("APP");
        List<ObjectInfo> objects = agent.listObjects("APP");

        Assertions.assertTrue(tables.stream().anyMatch(table ->
            "USER_SUMMARY_MV".equals(table.getName()) && "MATERIALIZED_VIEW".equals(table.getTable_type())
        ));
        Assertions.assertFalse(tables.stream().anyMatch(table ->
            "USER_SUMMARY_MV".equals(table.getName()) && "VIEW".equals(table.getTable_type())
        ));
        Assertions.assertTrue(objects.stream().anyMatch(object ->
            "USER_SUMMARY_MV".equals(object.getName()) && "MATERIALIZED_VIEW".equals(object.getObject_type())
        ));
    }

    @Test
    void filtersTableListingByRequestedObjectTypes() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection("id comment", null, true));
        setConnectedUsername(agent, "APP");

        List<TableInfo> views = agent.listTables("APP", List.of("VIEW"));
        List<TableInfo> materializedViews = agent.listTables("APP", List.of("MATERIALIZED_VIEW"));

        Assertions.assertTrue(views.stream().noneMatch(table -> "MATERIALIZED_VIEW".equals(table.getTable_type())));
        Assertions.assertTrue(views.stream().noneMatch(table -> "USER_SUMMARY_MV".equals(table.getName())));
        Assertions.assertEquals(List.of("USER_SUMMARY_MV"), materializedViews.stream().map(TableInfo::getName).toList());
    }

    @Test
    void classifiesGrantedCrossOwnerViewsWithoutSystemCatalogAccess() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, restrictedCrossOwnerMetadataConnection(sqls));
        setConnectedUsername(agent, "LIMITED_READER");
        MetadataListConstraints constraints = new MetadataListConstraints(
            null,
            20,
            null,
            List.of("VIEW", "MATERIALIZED_VIEW")
        );

        List<TableInfo> normalTables = agent.listTables("REPORTING");
        List<ObjectInfo> normalObjects = agent.listObjects("REPORTING");
        List<TableInfo> pagedTables = agent.listTables("REPORTING", constraints);
        List<ObjectInfo> pagedObjects = agent.listObjects("REPORTING", constraints);

        assertCrossOwnerTableTypes(normalTables);
        assertCrossOwnerObjectTypes(normalObjects);
        assertCrossOwnerTableTypes(pagedTables);
        assertCrossOwnerObjectTypes(pagedObjects);
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SYS.SYSOBJECTS materialized_view")));
        List<String> accessibleQueries = sqls.stream()
            .filter(sql -> sql.contains("FROM ALL_DEPENDENCIES"))
            .toList();
        Assertions.assertEquals(4, accessibleQueries.size(), String.join("\n", sqls));
        Assertions.assertEquals(2, accessibleQueries.stream().filter(sql -> sql.contains("LIMIT ?")).count());
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("DBMS_METADATA.GET_DDL('MATERIALIZED_VIEW'")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("USER_MVIEWS")), String.join("\n", sqls));
    }

    private static void assertCrossOwnerTableTypes(List<TableInfo> tables) {
        Assertions.assertEquals("VIEW", tables.stream()
            .filter(table -> "SALES_VIEW".equals(table.getName()))
            .findFirst().orElseThrow().getTable_type());
        Assertions.assertEquals("MATERIALIZED_VIEW", tables.stream()
            .filter(table -> "SALES_MV".equals(table.getName()))
            .findFirst().orElseThrow().getTable_type());
    }

    private static void assertCrossOwnerObjectTypes(List<ObjectInfo> objects) {
        Assertions.assertEquals("VIEW", objects.stream()
            .filter(object -> "SALES_VIEW".equals(object.getName()))
            .findFirst().orElseThrow().getObject_type());
        Assertions.assertEquals("MATERIALIZED_VIEW", objects.stream()
            .filter(object -> "SALES_MV".equals(object.getName()))
            .findFirst().orElseThrow().getObject_type());
    }

    @Test
    void readsMaterializedViewSourceWithDbmsMetadataType() {
        DamengAgent agent = new DamengAgent();
        List<String> params = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            objectSourceConnection(params, "CREATE MATERIALIZED VIEW \"APP\".\"USER_SUMMARY_MV\" AS SELECT 1 AS ID FROM DUAL")
        );

        ObjectSource source = agent.getObjectSource("APP", "USER_SUMMARY_MV", "MATERIALIZED_VIEW");

        Assertions.assertEquals(List.of("MATERIALIZED_VIEW", "USER_SUMMARY_MV", "APP"), params);
        Assertions.assertEquals("MATERIALIZED_VIEW", source.getObject_type());
        Assertions.assertTrue(source.getSource().contains("CREATE MATERIALIZED VIEW"), source.getSource());
    }

    @Test
    void fallsBackToViewCatalogWhenDbmsMetadataReportsInternalIndexError() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String sql = (String) args[0];
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                        if ("executeQuery".equals(statementMethod.getName())) {
                            throw new SQLException("未找到对象或不允许查询系统定义的内部索引");
                        }
                        if ("close".equals(statementMethod.getName())) {
                            return null;
                        }
                        return defaultValue(statementMethod.getReturnType());
                    });
                }
                if (sql.contains("ALL_VIEWS")) {
                    return metadataStatement(List.of(List.of("SELECT 1 AS ID FROM DUAL")));
                }
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        }));

        ObjectSource source = agent.getObjectSource("APP", "ACTIVE_VIEW", "VIEW");

        Assertions.assertTrue(source.getSource().contains("SELECT 1 AS ID FROM DUAL"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("系统字典视图"), source.getSource());
    }

    @Test
    void fallsBackToTriggerCatalogWhenDbmsMetadataPermissionDenied() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    return failingMetadataStatement(new SQLException("权限不足", "28000", -5669));
                }
                if (sql.contains("ALL_TRIGGERS")) {
                    return metadataStatement(List.of(List.of("BEGIN NULL; END;")));
                }
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        }));

        ObjectSource source = agent.getObjectSource("APP", "TRG_AUDIT", "TRIGGER");

        Assertions.assertTrue(source.getSource().contains("BEGIN NULL; END;"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("系统字典视图"), source.getSource());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("ALL_TRIGGERS")), String.join("\n", sqls));
    }

    @Test
    void tableDdlFallsBackToViewAndMaterializedViewCatalogDefinitions() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String sql = (String) args[0];
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    return failingMetadataStatement(new SQLException("未找到对象或不允许查询系统定义的内部索引"));
                }
                if (sql.contains("USER_MVIEWS")) {
                    String[] boundTable = {null};
                    return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                        if ("setString".equals(statementMethod.getName())) {
                            boundTable[0] = (String) statementArgs[1];
                            return null;
                        }
                        if ("executeQuery".equals(statementMethod.getName())) {
                            return metadataResultSet("ISSUE_3418_MV".equals(boundTable[0])
                                ? List.of(List.of("SELECT 1 AS ID FROM DUAL"))
                                : List.of());
                        }
                        if ("close".equals(statementMethod.getName())) {
                            return null;
                        }
                        return defaultValue(statementMethod.getReturnType());
                    });
                }
                if (sql.contains("SYS.SYSTEXTS")) {
                    return metadataStatement(List.of());
                }
                if (sql.contains("ALL_VIEWS")) {
                    return metadataStatement(List.of(List.of("SELECT 2 AS ID FROM DUAL")));
                }
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        }));
        setConnectedUsername(agent, "APP");

        String viewDdl = agent.getTableDdl("APP", "ACTIVE_VIEW");
        String materializedViewDdl = agent.getTableDdl("APP", "ISSUE_3418_MV");

        Assertions.assertEquals(
            "CREATE VIEW \"APP\".\"ACTIVE_VIEW\" AS SELECT 2 AS ID FROM DUAL;",
            viewDdl
        );
        Assertions.assertEquals(
            "CREATE MATERIALIZED VIEW \"APP\".\"ISSUE_3418_MV\" AS SELECT 1 AS ID FROM DUAL;",
            materializedViewDdl
        );
    }

    @Test
    void readsViewSourceWithDbmsMetadataType() {
        DamengAgent agent = new DamengAgent();
        List<String> params = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            objectSourceConnection(params, "CREATE VIEW \"APP\".\"V_PROCESSPLAN\" AS SELECT 1 AS ID FROM DUAL")
        );

        ObjectSource source = agent.getObjectSource("APP", "V_PROCESSPLAN", "VIEW");

        Assertions.assertEquals(List.of("VIEW", "V_PROCESSPLAN", "APP"), params);
        Assertions.assertEquals("VIEW", source.getObject_type());
        Assertions.assertTrue(source.getSource().contains("CREATE VIEW"), source.getSource());
    }

    @Test
    void fallsBackToAllSourceFunctionDdlWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("CREATE OR REPLACE FUNCTION \"APP\".\"CALC_SCORE\"(V_ID INT) RETURN INT AS"),
                    Arrays.asList("BEGIN"),
                    Arrays.asList("  RETURN V_ID * 2;"),
                    Arrays.asList("END;")
                ),
                null,
                List.of(),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "CALC_SCORE", "FUNCTION");

        Assertions.assertTrue(source.getSource().contains("CREATE OR REPLACE FUNCTION"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("RETURN V_ID * 2;"), source.getSource());
        Assertions.assertTrue(source.isEditable());
        Assertions.assertEquals(1, sqls.stream().filter(sql -> sql.contains("DBMS_METADATA.GET_DDL")).count());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("TYPE = ?")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("FROM ALL_SOURCE") && !sql.contains("TYPE = ?")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("SYS.SYSTEXTS")), String.join("\n", sqls));
    }

    @Test
    void matchesDamengProcedureTypeWhenAllSourceUsesProc() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            typedRoutineFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("CREATE OR REPLACE PROCEDURE \"APP\".\"REBUILD_CACHE\" AS"),
                    Arrays.asList("BEGIN NULL; END;")
                ),
                null,
                List.of(),
                "1"
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "REBUILD_CACHE", "PROCEDURE");

        Assertions.assertTrue(source.getSource().contains("CREATE OR REPLACE PROCEDURE"), source.getSource());
        Assertions.assertTrue(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE") && sql.contains("TYPE = ?")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SELECT o.INFO1")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("FROM ALL_SOURCE") && !sql.contains("TYPE = ?")), String.join("\n", sqls));
    }

    @Test
    void matchesDamengFunctionTypeWhenAllSourceUsesProc() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            typedRoutineFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("CREATE OR REPLACE FUNCTION \"APP\".\"CALC_SCORE\"(V_ID INT) RETURN INT AS"),
                    Arrays.asList("BEGIN RETURN V_ID * 2; END;")
                ),
                null,
                List.of(),
                "0"
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "CALC_SCORE", "FUNCTION");

        Assertions.assertTrue(source.getSource().contains("CREATE OR REPLACE FUNCTION"), source.getSource());
        Assertions.assertTrue(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SELECT o.INFO1")), String.join("\n", sqls));
    }

    @Test
    void doesNotReturnProcedureSourceForFunctionFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            typedRoutineFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("CREATE OR REPLACE PROCEDURE \"APP\".\"REBUILD_CACHE\" AS"),
                    Arrays.asList("BEGIN NULL; END;")
                ),
                null,
                List.of(),
                "1"
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "REBUILD_CACHE", "FUNCTION");

        Assertions.assertFalse(source.getSource().contains("CREATE OR REPLACE PROCEDURE"), source.getSource());
        Assertions.assertFalse(source.isEditable());
        Assertions.assertEquals(2, sqls.stream().filter(sql -> sql.contains("FROM ALL_SOURCE")).count(), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("FROM ALL_SOURCE") && !sql.contains("TYPE = ?")), String.join("\n", sqls));
    }

    @Test
    void fallsBackToAllSourceTypeDdlWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("CREATE OR REPLACE TYPE \"APP\".\"T_ADDR\" AS OBJECT("),
                    Arrays.asList("  CITY VARCHAR2(64)"),
                    Arrays.asList(")")
                ),
                null,
                List.of(),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "T_ADDR", "TYPE");

        Assertions.assertTrue(source.getSource().contains("CREATE OR REPLACE TYPE"), source.getSource());
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
    }

    @Test
    void fallsBackToCompleteCatalogSourceWhenGetDdlReturnsNullOrBlank() {
        for (String emptyDdl : Arrays.asList(null, "", "   ")) {
            for (String objectType : List.of("TYPE", "TYPE_BODY")) {
                String declaration = "TYPE_BODY".equals(objectType) ? "TYPE BODY" : "TYPE";
                DamengAgent agent = new DamengAgent();
                List<String> sqls = new ArrayList<>();
                TestSupport.setPrivateConnection(agent, getDdlResultWithCatalogConnection(
                    sqls,
                    emptyDdl,
                    List.of(List.of("CREATE OR REPLACE " + declaration + " \"APP\".\"T_ADDR\" AS"),
                        List.of("  CITY VARCHAR2(64)"), List.of("END;"))
                ));

                ObjectSource source = agent.getObjectSource("APP", "T_ADDR", objectType);

                Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE " + declaration), source.getSource());
                Assertions.assertFalse(source.isEditable());
                Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
            }
        }

        DamengAgent noCatalogAgent = new DamengAgent();
        TestSupport.setPrivateConnection(noCatalogAgent,
            getDdlResultWithCatalogConnection(new ArrayList<>(), "", List.of()));
        Assertions.assertThrows(RuntimeException.class,
            () -> noCatalogAgent.getObjectSource("APP", "T_ADDR", "TYPE"));
    }

    @Test
    void returnsTypeBodySourceOnlyForTypeBodyAndTypeSourceOnlyForType() {
        for (String[] requestedAndDeclaration : List.of(
            new String[] {"TYPE", "CREATE OR REPLACE TYPE \"APP\".\"T_ADDR\" AS OBJECT (CITY VARCHAR2(64));"},
            new String[] {"TYPE_BODY", "\nCREATE OR REPLACE TYPE BODY \"APP\".\"T_ADDR\" AS MEMBER FUNCTION CITY_NAME RETURN VARCHAR2 IS\n  TYPE local_items IS TABLE OF NUMBER;\n  /* Example text, not a second type:\n     CREATE TYPE demo AS OBJECT (n NUMBER);\n  */\n  v_example VARCHAR2(100) := q'!CREATE TYPE demo AS OBJECT (\nn NUMBER);!';\n  BEGIN RETURN 'X'; END; END;"}
        )) {
            DamengAgent agent = new DamengAgent();
            TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
                missingDbmsMetadataPackageError(), new ArrayList<>(),
                List.of(List.of(requestedAndDeclaration[1])), null, List.of(), null));

            ObjectSource source = agent.getObjectSource("APP", "T_ADDR", requestedAndDeclaration[0]);

            Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE " + ("TYPE_BODY".equals(requestedAndDeclaration[0]) ? "TYPE BODY" : "TYPE")), source.getSource());
            if ("TYPE_BODY".equals(requestedAndDeclaration[0])) {
                Assertions.assertTrue(source.getSource().contains("TYPE local_items IS TABLE OF NUMBER"), source.getSource());
                Assertions.assertTrue(source.getSource().contains("CREATE TYPE demo AS OBJECT"), source.getSource());
                Assertions.assertTrue(source.getSource().contains("q'!CREATE TYPE demo AS OBJECT"), source.getSource());
            }
            Assertions.assertFalse(source.isEditable());
        }
    }

    @Test
    void rejectsWrongTypeHeadersAndBindsSystemTextLookupToExactTypeCategory() {
        String typeDdl = "CREATE OR REPLACE TYPE \"APP\".\"T_ADDR\" AS OBJECT (CITY VARCHAR2(64));";
        String typeBodyDdl = "CREATE OR REPLACE TYPE BODY \"APP\".\"T_ADDR\" AS MEMBER FUNCTION CITY_NAME RETURN VARCHAR2 IS BEGIN RETURN 'X'; END; END;";
        for (String[] requestedAndWrongSource : List.of(
            new String[] {"TYPE_BODY", typeDdl},
            new String[] {"TYPE", typeBodyDdl}
        )) {
            DamengAgent agent = new DamengAgent();
            List<String> sqls = new ArrayList<>();
            List<String> boundValues = new ArrayList<>();
            TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
                missingDbmsMetadataPackageError(), sqls, List.of(), missingCatalogViewError("ALL_SOURCE"),
                List.of(List.of(requestedAndWrongSource[1])), null, boundValues));

            Assertions.assertThrows(RuntimeException.class,
                () -> agent.getObjectSource("APP", "T_ADDR", requestedAndWrongSource[0]));
            String query = sqls.stream().filter(sql -> sql.contains("SYS.SYSTEXTS")).findFirst().orElseThrow();
            Assertions.assertTrue(query.contains("a.OBJECT_ID = o.ID"), query);
            Assertions.assertTrue(query.contains("a.OWNER = s.NAME AND a.OBJECT_NAME = o.NAME"), query);
            Assertions.assertTrue(query.contains("a.OBJECT_TYPE = ?"), query);
            Assertions.assertEquals(List.of("APP", "T_ADDR", "TYPE_BODY".equals(requestedAndWrongSource[0])
                ? "TYPE BODY" : "TYPE"), boundValues);
        }
    }

    @Test
    void readsCorrectTypeBodyFromSystemTextsFallback() {
        String typeBodyDdl = "\nTYPE BODY \"APP\".\"T_ADDR\" AS MEMBER FUNCTION CITY_NAME RETURN VARCHAR2 IS\n  TYPE local_items IS TABLE OF NUMBER;\n  /* Example text, not a second type:\n     CREATE TYPE demo AS OBJECT (n NUMBER);\n  */\n  v_example VARCHAR2(100) := q'!CREATE TYPE demo AS OBJECT (\nn NUMBER);!';\n  BEGIN RETURN 'X'; END; END;";
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> boundValues = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            missingDbmsMetadataPackageError(), sqls, List.of(), missingCatalogViewError("ALL_SOURCE"),
            List.of(List.of(typeBodyDdl)), null, boundValues));

        ObjectSource source = agent.getObjectSource("APP", "T_ADDR", "TYPE_BODY");

        Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE TYPE BODY"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("TYPE local_items IS TABLE OF NUMBER"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("CREATE TYPE demo AS OBJECT"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("q'!CREATE TYPE demo AS OBJECT"), source.getSource());
        Assertions.assertFalse(source.isEditable());
        String query = sqls.stream().filter(sql -> sql.contains("SYS.SYSTEXTS")).findFirst().orElseThrow();
        Assertions.assertTrue(query.contains("a.OBJECT_ID = o.ID"), query);
        Assertions.assertTrue(query.contains("a.OWNER = s.NAME AND a.OBJECT_NAME = o.NAME"), query);
        Assertions.assertTrue(query.contains("a.OBJECT_TYPE = ?"), query);
        Assertions.assertEquals(List.of("APP", "T_ADDR", "TYPE BODY"), boundValues);
    }

    @Test
    void fallsBackToAllSourcePackageBodyDdlWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("CREATE OR REPLACE PACKAGE BODY \"APP\".\"PKG_DEMO\" AS"),
                    Arrays.asList("  PROCEDURE P IS BEGIN NULL; END;"),
                    Arrays.asList("END PKG_DEMO;")
                ),
                null,
                List.of(),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "PKG_DEMO", "PACKAGE_BODY");

        Assertions.assertTrue(source.getSource().contains("CREATE OR REPLACE PACKAGE BODY"), source.getSource());
        Assertions.assertTrue(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
    }

    @Test
    void wrapsBareAllSourcePackageBodyAsExecutableDdl() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(
                    Arrays.asList("PACKAGE BODY \"APP\".\"PKG_DEMO\" AS"),
                    Arrays.asList("  PROCEDURE P IS BEGIN NULL; END;"),
                    Arrays.asList("END PKG_DEMO;")
                ),
                null,
                List.of(),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "PKG_DEMO", "PACKAGE_BODY");

        Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE PACKAGE BODY"), source.getSource());
        Assertions.assertTrue(source.isEditable());
    }

    @Test
    void viewFallbackPreservesOriginalDefinitionBeforeNormalizedBody() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        List<String> params = new ArrayList<>();
        String ddl = "/* app */ create or replace view APP.V_ACTIVE_USERS as\n"
            + "select id from users\n-- where retired = 0";
        TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
            missingDbmsMetadataPackageError(), sqls, List.of(), null,
            List.of(List.of(ddl), List.of("SELECT ID FROM USERS")), null, params));

        ObjectSource source = agent.getObjectSource("APP", "V_ACTIVE_USERS", "VIEW");

        Assertions.assertEquals(ddl, source.getSource());
        Assertions.assertEquals(List.of("APP", "V_ACTIVE_USERS"), params);
        String sql = sqls.stream().filter(q -> q.contains("SYS.SYSTEXTS")).findFirst().orElseThrow();
        Assertions.assertTrue(sql.contains("OBJECT_TYPE = 'VIEW'") && sql.contains("SEQNO = 0"), sql);
        Assertions.assertEquals(ddl, agent.getTableDdl("APP", "V_ACTIVE_USERS"));
        Assertions.assertEquals(List.of("APP", "V_ACTIVE_USERS", "APP", "V_ACTIVE_USERS"), params);
        Assertions.assertTrue(sqls.stream().noneMatch(q -> q.contains("FROM ALL_VIEWS")));
    }

    @Test
    void viewFallbackRejectsOtherDeclarationsAndHandlesMissingSystemTexts() {
        for (SQLException error : new SQLException[] {null, missingCatalogViewError("SYS.SYSTEXTS")}) {
            DamengAgent agent = new DamengAgent();
            TestSupport.setPrivateConnection(agent, catalogFallbackConnection(
                missingDbmsMetadataPackageError(), new ArrayList<>(), List.of(), null,
                List.of(List.of("CREATE TABLE APP.V_ACTIVE_USERS(ID INT)")), error));
            ObjectSource source = agent.getObjectSource("APP", "V_ACTIVE_USERS", "VIEW");
            Assertions.assertTrue(source.getSource().contains("SELECT 1 AS ID FROM DUAL"));
            Assertions.assertEquals("CREATE VIEW \"APP\".\"V_ACTIVE_USERS\" AS SELECT 1 AS ID FROM DUAL;",
                agent.getTableDdl("APP", "V_ACTIVE_USERS"));
            Assertions.assertFalse(source.isEditable());
        }
    }

    @Test
    void fallsBackToViewTextWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(missingDbmsMetadataPackageError(), sqls, List.of(), null, List.of(), null)
        );

        ObjectSource source = agent.getObjectSource("APP", "V_ACTIVE_USERS", "VIEW");

        Assertions.assertTrue(source.getSource().contains("SELECT 1 AS ID FROM DUAL"), source.getSource());
        // 字典视图正文不包含完整 CREATE VIEW 头，标记为不可编辑。
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(source.getSource().startsWith("--"), source.getSource());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_VIEWS")), String.join("\n", sqls));
    }

    @Test
    void fallsBackToTriggerBodyWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(missingDbmsMetadataPackageError(), sqls, List.of(), null, List.of(), null)
        );

        ObjectSource source = agent.getObjectSource("APP", "TRG_USERS", "TRIGGER");

        Assertions.assertTrue(source.getSource().contains("CREATE TRIGGER"), source.getSource());
        // 触发器正文可能不含完整创建语句头，标记为不可编辑。
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(source.getSource().startsWith("--"), source.getSource());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_TRIGGERS")), String.join("\n", sqls));
    }

    @Test
    void reconstructsSequenceDdlWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(missingDbmsMetadataPackageError(), sqls, List.of(), null, List.of(), null)
        );

        ObjectSource source = agent.getObjectSource("APP", "SEQ_ORDERS", "SEQUENCE");

        Assertions.assertTrue(
            source.getSource().contains("CREATE SEQUENCE \"APP\".\"SEQ_ORDERS\""),
            source.getSource()
        );
        Assertions.assertTrue(source.getSource().contains("INCREMENT BY 5"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("MAXVALUE 9999999999"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("CACHE 20"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("NOCYCLE"), source.getSource());
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SEQUENCES")), String.join("\n", sqls));
    }

    @Test
    void fallsBackToSysTextsWhenAllSourceIsUnavailable() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(),
                missingCatalogViewError("ALL_SOURCE"),
                List.of(
                    Arrays.asList("CREATE OR REPLACE FUNCTION \"APP\".\"CALC_SCORE\"(V_ID INT) RETURN INT AS"),
                    Arrays.asList("BEGIN"),
                    Arrays.asList("  RETURN V_ID * 2;"),
                    Arrays.asList("END;")
                ),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "CALC_SCORE", "FUNCTION");

        Assertions.assertTrue(source.getSource().contains("CREATE OR REPLACE FUNCTION"), source.getSource());
        Assertions.assertTrue(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SYS.SYSTEXTS") && sql.contains("SYS.SYSOBJECTS")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SELECT t.TXT") && sql.contains("ORDER BY t.SEQNO")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("SYS.SYSTEXTS") && (sql.contains("t.TEXT") || sql.contains("t.LINE"))), String.join("\n", sqls));
    }

    @Test
    void doesNotReturnProcedureSourceForFunctionSysTextsFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            typedRoutineFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(),
                missingCatalogViewError("ALL_SOURCE"),
                List.of(
                    Arrays.asList("CREATE OR REPLACE PROCEDURE \"APP\".\"REBUILD_CACHE\" AS"),
                    Arrays.asList("BEGIN NULL; END;")
                ),
                "1"
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "REBUILD_CACHE", "FUNCTION");

        Assertions.assertFalse(source.getSource().contains("CREATE OR REPLACE PROCEDURE"), source.getSource());
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SELECT t.TXT") && sql.contains("ORDER BY t.SEQNO")), String.join("\n", sqls));
    }

    @Test
    void wrapsBareSysTextsTypeAsExecutableDdl() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(),
                missingCatalogViewError("ALL_SOURCE"),
                List.of(
                    Arrays.asList("TYPE \"APP\".\"T_ADDR\" AS OBJECT("),
                    Arrays.asList("  CITY VARCHAR2(64)"),
                    Arrays.asList(")")
                ),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "T_ADDR", "TYPE");

        Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE TYPE"), source.getSource());
        Assertions.assertFalse(source.isEditable());
    }

    @Test
    void keepsUnrecognizedRoutineCatalogTextReadOnly() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(Arrays.asList("BEGIN NULL; END;")),
                null,
                List.of(),
                null
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "PKG_DEMO", "PACKAGE");

        Assertions.assertTrue(source.getSource().startsWith("--"), source.getSource());
        Assertions.assertFalse(source.isEditable());
    }

    @Test
    void returnsUnavailablePlaceholderWhenAllCatalogSourcesFail() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                missingDbmsMetadataPackageError(),
                sqls,
                List.of(),
                missingCatalogViewError("ALL_SOURCE"),
                List.of(),
                missingCatalogViewError("SYS.SYSTEXTS")
            )
        );

        ObjectSource source = agent.getObjectSource("APP", "CALC_SCORE", "FUNCTION");

        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(source.getSource().startsWith("--"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("SP_CREATE_SYSTEM_PACKAGES"), source.getSource());
        Assertions.assertTrue(source.getSource().contains("DBMS_METADATA"), source.getSource());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SYS.SYSTEXTS")), String.join("\n", sqls));
    }

    @Test
    void typeGetterRejectsUnavailablePlaceholderWhenCatalogSourcesAreEmptyOrUnavailable() {
        for (String type : List.of("TYPE", "TYPE_BODY")) {
            DamengAgent emptyAgent = new DamengAgent();
            List<String> emptySqls = new ArrayList<>();
            TestSupport.setPrivateConnection(emptyAgent, catalogFallbackConnection(
                missingDbmsMetadataPackageError(), emptySqls, List.of(), null, List.of(), null));
            Assertions.assertThrows(RuntimeException.class, () -> emptyAgent.getObjectSource("APP", "T_NO_SOURCE", type));

            DamengAgent unavailableAgent = new DamengAgent();
            List<String> unavailableSqls = new ArrayList<>();
            TestSupport.setPrivateConnection(unavailableAgent, catalogFallbackConnection(
                missingDbmsMetadataPackageError(), unavailableSqls, List.of(),
                missingCatalogViewError("ALL_SOURCE"), List.of(), missingCatalogViewError("SYS.SYSTEXTS")));
            Assertions.assertThrows(RuntimeException.class, () -> unavailableAgent.getObjectSource("APP", "T_NO_SOURCE", type));
            Assertions.assertTrue(unavailableSqls.stream().anyMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", unavailableSqls));
            Assertions.assertTrue(unavailableSqls.stream().anyMatch(sql -> sql.contains("SYS.SYSTEXTS")), String.join("\n", unavailableSqls));
        }
    }

    @Test
    void propagatesConnectionResetWithoutCatalogFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(
                new SQLException("DBMS_METADATA.GET_DDL connection reset"),
                sqls,
                List.of(),
                null,
                List.of(),
                null
            )
        );

        RuntimeException error = Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.getObjectSource("APP", "CALC_SCORE", "FUNCTION")
        );

        Assertions.assertEquals("DBMS_METADATA.GET_DDL connection reset", error.getCause().getMessage());
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
    }

    @Test
    void doesNotFallBackForUnrelatedDbmsMetadataErrors() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        SQLException unrelated = new SQLException("DBMS_METADATA.GET_DDL 内部执行错误", "99999", -9001);
        TestSupport.setPrivateConnection(
            agent,
            catalogFallbackConnection(unrelated, sqls, List.of(), null, List.of(), null)
        );

        Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.getObjectSource("APP", "CALC_SCORE", "FUNCTION")
        );

        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("FROM ALL_SOURCE")), String.join("\n", sqls));
    }

    @Test
    void tableDdlFallsBackWhenDbmsMetadataPackageIsMissing() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            metadataConnectionWithDbmsMetadataError(
                sqls,
                "[-2207]:无法解析的成员访问表达式[SF_DBMS_METADATA_RETURN_DDL]\n[-3325]:包/对象[DBMS_METADATA]解析失败"
            )
        );

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"USERS\""), ddl);
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("ALL_TAB_COLUMNS")), String.join("\n", sqls));
        Assertions.assertEquals(1, sqls.stream().filter(sql -> sql.contains("DBMS_METADATA.GET_DDL")).count());
    }

    @Test
    void triggerMetadataToleratesCatalogViewsWithoutOracleTriggerColumns() {
        DamengAgent agent = new DamengAgent();
        // 部分达梦版本的 ALL_TRIGGERS 没有 TRIGGER_TYPE/TRIGGER_BODY 等列：
        // 按列名容错读取只应丢掉这些字段，不能影响触发器列表本身。
        TestSupport.setPrivateConnection(
            agent,
            triggerCatalogConnection(
                new ArrayList<>(),
                List.of("TRIGGER_NAME", "TRIGGERING_EVENT"),
                List.of(List.of("TRG_USERS", "INSERT")),
                null
            )
        );

        List<TriggerInfo> triggers = agent.listTriggers("APP", "USERS");

        Assertions.assertEquals(1, triggers.size());
        Assertions.assertEquals("TRG_USERS", triggers.get(0).getName());
        Assertions.assertEquals("INSERT", triggers.get(0).getEvent());
        Assertions.assertEquals("", triggers.get(0).getTiming());
        Assertions.assertEquals("", triggers.get(0).getStatement());
    }

    @Test
    void triggerMetadataCarriesBodyTypeConditionAndStatusForStructureEditor() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            triggerCatalogConnection(
                sqls,
                List.of("TRIGGER_NAME", "TRIGGERING_EVENT", "TRIGGER_TYPE", "STATUS", "WHEN_CLAUSE", "TRIGGER_BODY"),
                List.of(List.of(
                    "TRG_USERS",
                    "INSERT OR UPDATE",
                    "before each row",
                    "DISABLED",
                    "NEW.ID > 0",
                    "BEGIN\n  NULL;\nEND;"
                )),
                null
            )
        );

        List<TriggerInfo> triggers = agent.listTriggers("APP", "USERS");

        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_TRIGGERS")), String.join("\n", sqls));
        Assertions.assertEquals(1, triggers.size());
        TriggerInfo trigger = triggers.get(0);
        Assertions.assertEquals("TRG_USERS", trigger.getName());
        Assertions.assertEquals("INSERT OR UPDATE", trigger.getEvent());
        Assertions.assertEquals("BEFORE EACH ROW", trigger.getTiming());
        Assertions.assertEquals("BEGIN\n  NULL;\nEND;", trigger.getStatement());
        Assertions.assertEquals("NEW.ID > 0", trigger.getCondition());
        Assertions.assertEquals(Boolean.FALSE, trigger.getEnabled());
    }

    @Test
    void listTriggersFallsBackToNamesWhenCatalogViewIsUnreadable() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(
            agent,
            triggerCatalogConnection(
                sqls,
                List.of("TRIGGER_NAME", "TRIGGERING_EVENT", "TRIGGER_TYPE"),
                List.of(List.of("TRG_USERS", "INSERT", "")),
                new SQLException("[-2106]:表或视图不存在[ALL_TRIGGERS]", "42000", -2106)
            )
        );

        List<TriggerInfo> triggers = agent.listTriggers("APP", "USERS");

        Assertions.assertEquals(1, triggers.size());
        Assertions.assertEquals("TRG_USERS", triggers.get(0).getName());
        Assertions.assertTrue(
            sqls.stream().anyMatch(sql -> sql.contains("'' AS TRIGGER_TYPE")),
            String.join("\n", sqls)
        );
    }

    @Test
    void mapsColumnCommentFromMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection());

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals(1, columns.size());
        Assertions.assertEquals("id comment", columns.get(0).getComment());
    }

    @Test
    void mapsColumnCommentFromFallbackMetadataViews() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection(null, "fallback id comment"));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals(1, columns.size());
        Assertions.assertEquals("fallback id comment", columns.get(0).getComment());
    }

    @Test
    void mapsIdentityColumnExtraFromSysColumns() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection());

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals(1, columns.size());
        Assertions.assertEquals("identity", columns.get(0).getExtra());
    }

    @Test
    void readsIdentityColumnsFromDdlText() {
        Assertions.assertEquals(
            java.util.Set.of("ID"),
            DamengAgent.identityColumnsFromDdlText(
                "CREATE TABLE \"DBX_TEST\".\"T\"\n(\n\"ID\" INT IDENTITY(1, 1) NOT NULL,\n"
                    + "\"NAME\" VARCHAR(64),\nNOT CLUSTER PRIMARY KEY(\"ID\")) STORAGE(ON \"MAIN\") ;"
            )
        );
    }

    @Test
    void ignoresIdentityLookalikesInDdlText() {
        // A column *named* IDENTITY whose default merely contains the word must not be reported,
        // and neither must a table-level constraint that mentions it.
        Assertions.assertEquals(
            java.util.Set.of(),
            DamengAgent.identityColumnsFromDdlText(
                "CREATE TABLE \"DBX_TEST\".\"T\"\n(\n\"IDENTITY\" VARCHAR(32) DEFAULT 'IDENTITY(1,1)',\n"
                    + "\"PLAIN\" INT,\n\"IDENTITY_KIND\" VARCHAR(8)) STORAGE(ON \"MAIN\") ;"
            )
        );
    }

    @Test
    void readsEveryIdentityColumnFromDdlText() {
        Assertions.assertEquals(
            java.util.Set.of("A", "C"),
            DamengAgent.identityColumnsFromDdlText(
                "CREATE TABLE \"S\".\"T\"\n(\n\"A\" BIGINT IDENTITY(1, 1),\n\"B\" VARCHAR(9),\n"
                    + "\"C\" INT identity(100, 5) NOT NULL,\nCLUSTER PRIMARY KEY(\"A\", \"C\")) ;"
            )
        );
    }

    @Test
    void toleratesDdlTextThatCannotBeParsed() {
        Assertions.assertEquals(java.util.Set.of(), DamengAgent.identityColumnsFromDdlText(null));
        Assertions.assertEquals(java.util.Set.of(), DamengAgent.identityColumnsFromDdlText(""));
        Assertions.assertEquals(java.util.Set.of(), DamengAgent.identityColumnsFromDdlText("CREATE TABLE \"S\".\"T\""));
    }

    @Test
    void fallsBackToTableDdlWhenSysColumnsIsNotReadable() {
        // Ordinary Dameng accounts have no SELECT on SYS.SYSCOLUMNS. Without the fallback the
        // identity column looks like a plain NOT NULL column and the grid sends its value.
        List<String> sqls = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedAccountConnection(sqls, List.of()));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals(1, columns.size());
        Assertions.assertEquals("identity", columns.get(0).getExtra());
        Assertions.assertTrue(
            sqls.stream().anyMatch(sql -> sql.contains("DBMS_METADATA.GET_DDL")),
            sqls.toString()
        );
    }

    @Test
    void fallsBackToJdbcPrimaryKeysWhenConstraintDictionaryIsEmpty() {
        // ALL_CONS_COLUMNS yields no rows (not an error) for those same accounts.
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedAccountConnection(new ArrayList<>(), List.of()));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals(1, columns.size());
        Assertions.assertTrue(columns.get(0).getIs_primary_key());
    }

    @Test
    void keepsPrimaryKeysFromConstraintDictionaryWhenReadable() {
        // The JDBC fallback must not displace the dictionary answer when that one works.
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, restrictedAccountConnection(new ArrayList<>(), List.of(List.of("ID"))));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertTrue(columns.get(0).getIs_primary_key());
    }

    @Test
    void doesNotReadTableDdlWhenSysColumnsIsReadableButEmpty() {
        // A readable-but-empty SYS.SYSCOLUMNS means "no identity column" and must stay cheap.
        List<String> sqls = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection(null, null, false, List.of(), sqls));

        agent.getColumns("APP", "USERS");

        Assertions.assertTrue(
            sqls.stream().noneMatch(sql -> sql.contains("DBMS_METADATA.GET_DDL")),
            sqls.toString()
        );
    }

    /**
     * A connection shaped like a non-DBA Dameng account: SYS.SYSCOLUMNS raises a permission error
     * and the constraint dictionary answers with no rows, while the table DDL and the driver's own
     * primary-key metadata both still work.
     */
    private static Connection restrictedAccountConnection(List<String> sqls, List<List<Object>> constraintRows) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            if ("getPrimaryKeys".equals(method.getName())) {
                return metadataResultSet(List.of(List.of("ID")));
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("getMetaData".equals(name)) {
                return metadata;
            }
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("SYS.SYSCOLUMNS")) {
                    return failingMetadataStatement("没有[SYSCOLUMNS]对象的查询权限");
                }
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    return metadataStatement(List.of(List.of(
                        "CREATE TABLE \"APP\".\"USERS\"\n(\n\"ID\" INT IDENTITY(1, 1) NOT NULL)"
                            + " STORAGE(ON \"MAIN\", CLUSTERBTR) ;"
                    )));
                }
                if (sql.contains("ALL_CONS_COLUMNS")) {
                    return metadataStatement(constraintRows);
                }
                if (sql.contains("ALL_TAB_COLUMNS")) {
                    return metadataStatement(defaultColumnMetadataRows("id comment"));
                }
                return metadataStatement(List.of());
            }
            if ("close".equals(name) || "isClosed".equals(name)) {
                return "isClosed".equals(name) ? Boolean.FALSE : null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    @Test
    void fallsBackToExactJdbcColumnsWhenDm8CannotResolveTypeWithLength() {
        SQLException failure = new SQLException("第17 行附近出现错误:\n无法解析的成员访问表达式[SF_GET_TYPE_WITH_LENGTH]", "22000", -2207);
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, columnFailureConnection(failure, (method, args) -> {
            Assertions.assertArrayEquals(new Object[]{null, "APP!_1", "T!%A", "%"}, args);
            List<String> labels = List.of("TABLE_SCHEM", "TABLE_NAME", "COLUMN_NAME", "TYPE_NAME", "COLUMN_SIZE",
                "DECIMAL_DIGITS", "IS_NULLABLE", "COLUMN_DEF", "IS_AUTOINCREMENT", "REMARKS");
            Object[][] rows = {
                {"APPX1", "T%A", "OTHER_OWNER"}, {"APP_1", "TBA", "OTHER_TABLE"},
                {"APP_1", "T%A", "ID", "INT", 10, 0, "NO", null, "NO", "编号"},
                {"APP_1", "T%A", "LABEL", "VARCHAR2", 32, 7, "YES", "'默认'", "NO", "标签"},
                {"APP_1", "T%A", "AMOUNT", "DECIMAL", 12, 2, "NO", "0", "NO", "金额"},
                {"APP_1", "T%A", "CODE", "VARCHAR", 16, 0, "YES", null, "NO", "编码"}
            };
            int[] index = {-1};
            return proxy(ResultSet.class, (read, key) -> switch (read.getName()) {
                case "next" -> ++index[0] < rows.length;
                case "getString", "getObject" -> rows[index[0]][labels.indexOf(key[0])];
                default -> defaultValue(read.getReturnType());
            });
        }));

        List<ColumnInfo> columns = agent.getColumns("APP_1", "T%A");
        Assertions.assertEquals(List.of("ID", "LABEL", "AMOUNT", "CODE"), columns.stream().map(ColumnInfo::getName).toList());
        Assertions.assertTrue(columns.get(0).getIs_primary_key());
        Assertions.assertEquals("identity", columns.get(0).getExtra());
        Assertions.assertFalse(columns.get(0).getIs_nullable());
        Assertions.assertTrue(columns.get(1).getIs_nullable());
        Assertions.assertEquals("VARCHAR2(32 CHAR)", columns.get(1).getData_type());
        Assertions.assertEquals(32, columns.get(1).getCharacter_maximum_length());
        Assertions.assertEquals("'默认'", columns.get(1).getColumn_default());
        Assertions.assertEquals("标签", columns.get(1).getComment());
        Assertions.assertEquals("DECIMAL(12,2)", columns.get(2).getData_type());
        Assertions.assertEquals(12, columns.get(2).getNumeric_precision());
        Assertions.assertEquals(2, columns.get(2).getNumeric_scale());
        Assertions.assertEquals("VARCHAR(16 BYTE)", columns.get(3).getData_type());
    }

    @Test
    void doesNotRetryUnrelatedColumnErrors() {
        for (SQLException failure : List.of(
            new SQLException("无法解析的成员访问表达式[OTHER_FUNCTION]", "22000", -2207),
            new SQLException("SF_GET_TYPE_WITH_LENGTH", "42000", -2106),
            new SQLNonTransientConnectionException("SF_GET_TYPE_WITH_LENGTH", "08006", -2207)
        )) {
            DamengAgent agent = new DamengAgent();
            TestSupport.setPrivateConnection(agent, columnFailureConnection(failure, (method, args) -> {
                throw new AssertionError("不应重试 JDBC 列查询");
            }));
            RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.getColumns("APP", "T"));
            Assertions.assertSame(failure, error.getCause());
        }
    }

    @Test
    void keepsOriginalColumnErrorWhenJdbcCannotSeeTheTable() {
        SQLException failure = new SQLException("无法解析的成员访问表达式[SF_GET_TYPE_WITH_LENGTH]", "22000", -2207);
        DamengAgent agent = new DamengAgent();
        List<String> calls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, columnFailureConnection(failure, (method, args) -> {
            calls.add(method.getName());
            return metadataResultSet(List.of());
        }));
        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.getColumns("APP", "T"));
        Assertions.assertEquals(List.of("getColumns"), calls);
        Assertions.assertSame(failure, error.getCause());
    }

    @Test
    void preservesBothErrorsWhenJdbcColumnFallbackFails() {
        SQLException failure = new SQLException("字典查询失败");
        failure.setNextException(new SQLException("Cannot resolve [sf_get_type_with_length]", "22000", -2207));
        SQLException jdbcFailure = new SQLException("JDBC 列查询失败");
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, columnFailureConnection(failure, (method, args) -> { throw jdbcFailure; }));
        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.getColumns("APP", "T"));
        Assertions.assertSame(jdbcFailure, error.getCause());
        Assertions.assertArrayEquals(new Throwable[]{failure}, jdbcFailure.getSuppressed());
    }

    private static Connection columnFailureConnection(SQLException failure, MethodHandler getColumns) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> switch (method.getName()) {
            case "getSearchStringEscape" -> "!";
            case "getColumns" -> getColumns.handle(method, args);
            default -> defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("getMetaData".equals(method.getName())) return metadata;
            if ("prepareStatement".equals(method.getName())) {
                String sql = (String) args[0];
                if (sql.contains("ALL_TAB_COLUMNS")) return failingMetadataStatement(failure);
                if (sql.contains("ALL_CONS_COLUMNS") || sql.contains("SYS.SYSCOLUMNS")) {
                    return metadataStatement(List.of(List.of("ID")));
                }
                return metadataStatement(List.of());
            }
            return defaultValue(method.getReturnType());
        });
    }

    @Test
    void preservesCharacterLengthUnitsFromMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnectionForColumns(List.of(
            Arrays.asList("BYTE_VALUE", "VARCHAR2", "Y", null, null, 256, 64, "B", "byte length"),
            Arrays.asList("CHAR_VALUE", "VARCHAR", "Y", null, null, 256, 64, "C", "character length"),
            Arrays.asList("FIXED_VALUE", "CHAR", "Y", null, null, 40, 10, "C", "fixed length"),
            Arrays.asList("DEFAULT_VALUE", "VARCHAR2", "Y", null, null, 80, 20, null, "default length"),
            Arrays.asList("WORD_VALUE", "VARCHAR2", "Y", null, null, 128, 32, "BYTE", "word byte length"),
            Arrays.asList("NATIONAL_VALUE", "NVARCHAR2", "Y", null, null, 80, 20, "C", "national length"),
            Arrays.asList("NATIONAL_FIXED", "NCHAR", "Y", null, null, 40, 10, "B", "national fixed length"),
            // DM8 reports CHAR_USED as 'B' for byte- and character-length columns alike and
            // records the declared unit in SCALE instead.
            Arrays.asList("SCALE_CHAR_VAR", "VARCHAR2", "Y", null, 7, 40, 10, "B", "dameng char unit"),
            Arrays.asList("SCALE_CHAR_FIXED", "CHAR", "Y", null, 8, 10, 10, "B", "dameng fixed char unit"),
            Arrays.asList("SCALE_BYTE_VAR", "VARCHAR2", "Y", null, 0, 10, 10, "B", "dameng byte unit")
        )));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals("VARCHAR2(256 BYTE)", columns.get(0).getData_type());
        Assertions.assertEquals("VARCHAR(64 CHAR)", columns.get(1).getData_type());
        Assertions.assertEquals("CHAR(10 CHAR)", columns.get(2).getData_type());
        Assertions.assertEquals("VARCHAR2(20)", columns.get(3).getData_type());
        Assertions.assertEquals("VARCHAR2(128 BYTE)", columns.get(4).getData_type());
        Assertions.assertEquals("NVARCHAR2(20)", columns.get(5).getData_type());
        Assertions.assertEquals("NCHAR(10)", columns.get(6).getData_type());
        Assertions.assertEquals("VARCHAR2(10 CHAR)", columns.get(7).getData_type());
        Assertions.assertEquals("CHAR(10 CHAR)", columns.get(8).getData_type());
        Assertions.assertEquals("VARCHAR2(10 BYTE)", columns.get(9).getData_type());
    }

    @Test
    void readsDeclaredLengthWhenAllTabColumnsHasNoCharacterLength() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnectionForColumns(
            List.of(
                // DM8 leaves CHAR_LENGTH at 0 for NVARCHAR2 and reports the byte length in
                // DATA_LENGTH, so the declared character length has to come from SYSCOLUMNS.
                Arrays.asList("NATIONAL_VALUE", "NVARCHAR2", "Y", null, 7, 400, 0, null, "national length"),
                Arrays.asList("BIG_CHAR_VALUE", "VARCHAR2", "Y", null, 7, 800, 0, "B", "char unit from scale")
            ),
            List.of(Arrays.asList("NATIONAL_VALUE", 100), Arrays.asList("BIG_CHAR_VALUE", 200))
        ));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals("NVARCHAR2(100)", columns.get(0).getData_type());
        Assertions.assertEquals("VARCHAR2(200 CHAR)", columns.get(1).getData_type());
    }

    @Test
    void appendsTableAndColumnCommentsToTableDdl() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            "id comment",
            null,
            false,
            List.of(),
            sqls
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"USERS\""), ddl);
        Assertions.assertTrue(ddl.contains("COMMENT ON TABLE \"APP\".\"USERS\" IS '用户示例表';"), ddl);
        Assertions.assertTrue(ddl.contains("COMMENT ON COLUMN \"APP\".\"USERS\".\"ID\" IS 'id comment';"), ddl);
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("FROM ALL_COL_COMMENTS")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_CONS_COLUMNS")), String.join("\n", sqls));
    }

    @Test
    void closesDbmsMetadataResultBeforeLoadingSupplementalDdlMetadata() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, metadataConnection());

        Assertions.assertDoesNotThrow(() -> agent.getTableDdl("APP", "USERS"));
    }

    @Test
    void disablesParallelExecutionForTableDdlMetadataQueries() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            "id comment",
            null,
            false,
            List.of(),
            sqls
        ));

        agent.getTableDdl("APP", "USERS");

        List<String> ddlMetadataSql = sqls.stream()
            .filter(sql -> sql.contains("DBMS_METADATA.GET_DDL")
                || sql.contains("ALL_TAB_COLUMNS")
                || sql.contains("ALL_CONS_COLUMNS")
                || sql.contains("SYS.SYSCOLUMNS")
                || sql.contains("ALL_TAB_COMMENTS")
                || sql.contains("ALL_INDEXES"))
            .toList();
        Assertions.assertFalse(ddlMetadataSql.isEmpty());
        Assertions.assertTrue(
            ddlMetadataSql.stream().allMatch(sql -> sql.startsWith("SELECT /*+ PARALLEL(1) */")),
            String.join("\n", ddlMetadataSql)
        );
    }

    @Test
    void readsFullTableDdlFromCharacterStreamWhenGetStringIsTruncated() {
        DamengAgent agent = new DamengAgent();
        String fullDdl = "CREATE TABLE \"APP\".\"USERS\" (\n  \"ID\" NUMBER,\n  \"PAYLOAD\" VARCHAR2(2000)\n);\n-- "
            + "x".repeat(5000)
            + "\n-- DBX_FULL_DDL_END";
        TestSupport.setPrivateConnection(agent, metadataConnection(
            "id comment",
            null,
            false,
            List.of(),
            null,
            fullDdl
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("DBX_FULL_DDL_END"), ddl);
    }

    @Test
    void fallsBackToGeneratedTableDdlWhenDbmsMetadataPermissionIsDenied() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnectionWithDbmsMetadataError(
            sqls,
            "没有[SYS.DBMS_METADATA.GET_DDL]对象的执行权限"
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"USERS\""), ddl);
        Assertions.assertTrue(ddl.contains("\"ID\" NUMBER(10) NOT NULL"), ddl);
        Assertions.assertTrue(ddl.contains("COMMENT ON COLUMN \"APP\".\"USERS\".\"ID\" IS 'id comment';"), ddl);
        Assertions.assertEquals(1, sqls.stream().filter(sql -> sql.contains("DBMS_METADATA.GET_DDL")).count());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("ALL_TAB_COLUMNS")), String.join("\n", sqls));
    }

    @Test
    void appendsColumnCommentsFromFallbackViewsWhenAllColCommentsEmpty() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            null,
            "fallback id comment",
            false,
            List.of(),
            sqls
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("COMMENT ON COLUMN \"APP\".\"USERS\".\"ID\" IS 'fallback id comment';"), ddl);
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("USER_COL_COMMENTS")), String.join("\n", sqls));
    }

    @Test
    void doesNotQueryUserColCommentsWhenSchemaDiffersFromConnectedUser() {
        DamengAgent agent = new DamengAgent();
        setConnectedUsername(agent, "SYSDBA");
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            null,
            "fallback id comment",
            false,
            List.of(),
            sqls
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertFalse(sqls.stream().anyMatch(sql -> sql.contains("USER_COL_COMMENTS")), String.join("\n", sqls));
        Assertions.assertFalse(ddl.contains("fallback id comment"), ddl);
    }

    @Test
    void propagatesNonPermissionDbmsMetadataErrorsWithoutFallback() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnectionWithDbmsMetadataError(
            sqls,
            "DBMS_METADATA.GET_DDL connection reset"
        ));

        RuntimeException error = Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.getTableDdl("APP", "USERS")
        );

        Assertions.assertEquals("DBMS_METADATA.GET_DDL connection reset", error.getCause().getMessage());
        Assertions.assertEquals(1, sqls.size());
        Assertions.assertTrue(sqls.get(0).contains("DBMS_METADATA.GET_DDL"), sqls.toString());
    }

    @Test
    void appendsIndependentIndexesToTableDdl() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnectionWithIndexes(sqls));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(
            ddl.contains("CREATE INDEX \"APP\".\"IDX_USERS_NAME\" ON \"APP\".\"USERS\" (\"NAME\");"),
            ddl
        );
        Assertions.assertTrue(
            ddl.contains("CREATE UNIQUE INDEX \"APP\".\"UX_USERS_EMAIL\" ON \"APP\".\"USERS\" (\"EMAIL\");"),
            ddl
        );
        Assertions.assertTrue(
            ddl.contains("CREATE SPATIAL INDEX \"APP\".\"IDX_USERS_GEO\" ON \"APP\".\"USERS\" (\"GEO\");"),
            ddl
        );
        Assertions.assertFalse(ddl.contains("PK_USERS"), ddl);
        String indexSql = sqls.stream().filter(sql -> sql.contains("SYS.SYSINDEXES")).findFirst().orElseThrow();
        Assertions.assertTrue(indexSql.contains("constraint_metadata.TYPE$ IN ('P', 'U')"), indexSql);
        Assertions.assertTrue(indexSql.contains("schema_object.NAME = ?"), indexSql);
        Assertions.assertTrue(indexSql.contains("table_object.NAME = ?"), indexSql);
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_INDEXES")), String.join("\n", sqls));
        long dbmsMetadataCalls = sqls.stream().filter(sql -> sql.contains("DBMS_METADATA.GET_DDL")).count();
        Assertions.assertEquals(1, dbmsMetadataCalls);
    }

    @Test
    void fallsBackToDictionaryViewsWhenSystemIndexCatalogIsUnavailable() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            "id comment",
            null,
            false,
            List.of(indexRow("IDX_USERS_NAME", "NAME", "N", "BT", 0)),
            sqls,
            "CREATE TABLE \"APP\".\"USERS\" (\n  \"ID\" NUMBER\n);",
            defaultColumnMetadataRows("id comment"),
            null,
            new SQLException("no SYS index catalog privilege")
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(
            ddl.contains("CREATE INDEX \"APP\".\"IDX_USERS_NAME\" ON \"APP\".\"USERS\" (\"NAME\");"),
            ddl
        );
        int systemQuery = indexOfSql(sqls, "SYS.SYSINDEXES");
        int fallbackQuery = indexOfSql(sqls, "ALL_INDEXES");
        Assertions.assertTrue(systemQuery >= 0, String.join("\n", sqls));
        Assertions.assertTrue(fallbackQuery > systemQuery, String.join("\n", sqls));
    }

    @Test
    void doesNotRetryIndexCatalogAfterConnectionFailure() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            "id comment",
            null,
            false,
            List.of(),
            sqls,
            "CREATE TABLE \"APP\".\"USERS\" (\n  \"ID\" NUMBER\n);",
            defaultColumnMetadataRows("id comment"),
            null,
            new SQLNonTransientConnectionException("connection lost")
        ));

        RuntimeException error = Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.getTableDdl("APP", "USERS")
        );

        Assertions.assertEquals("connection lost", error.getCause().getMessage());
        Assertions.assertTrue(sqls.stream().anyMatch(sql -> sql.contains("SYS.SYSINDEXES")), String.join("\n", sqls));
        Assertions.assertTrue(sqls.stream().noneMatch(sql -> sql.contains("ALL_INDEXES")), String.join("\n", sqls));
    }

    @Test
    void skipsDamengInternalIndexesWhenAppendingTableDdl() {
        DamengAgent agent = new DamengAgent();
        List<String> sqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, metadataConnection(
            "id comment",
            null,
            false,
            List.of(
                indexRow("IDX_USERS_NAME", "NAME", "N", "BT", 0),
                indexRow("SYS_INTERNAL_DDL", "ID", "N", "BT", 1)
            ),
            sqls
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(
            ddl.contains("CREATE INDEX \"APP\".\"IDX_USERS_NAME\" ON \"APP\".\"USERS\" (\"NAME\");"),
            ddl
        );
        Assertions.assertFalse(ddl.contains("SYS_INTERNAL_DDL"), ddl);
        Assertions.assertFalse(ddl.contains("INNER CLUSTER INDEX"), ddl);
        long dbmsMetadataCalls = sqls.stream().filter(sql -> sql.contains("DBMS_METADATA.GET_DDL")).count();
        Assertions.assertEquals(1, dbmsMetadataCalls);
    }

    private static Connection metadataConnection() {
        return metadataConnection("id comment", null);
    }

    private static Connection metadataConnection(String allColumnComment, String fallbackColumnComment) {
        return metadataConnection(allColumnComment, fallbackColumnComment, false);
    }

    private static Connection metadataConnection(String allColumnComment, String fallbackColumnComment, boolean includeMaterializedView) {
        return metadataConnection(allColumnComment, fallbackColumnComment, includeMaterializedView, List.of(), null);
    }

    private static Connection viewValidityConnection(
        List<String> sqls,
        List<String> validityParams,
        List<List<Object>> validityRows,
        SQLException validityError
    ) {
        return viewValidityConnection(
            sqls,
            validityParams,
            validityRows,
            validityError,
            List.of(
                List.of("VALID_VIEW", "VIEW", "valid view"),
                List.of("INVALID_VIEW", "VIEW", "invalid view")
            )
        );
    }

    private static Connection viewValidityConnection(
        List<String> sqls,
        List<String> validityParams,
        List<List<Object>> validityRows,
        SQLException validityError,
        List<List<Object>> tableRows
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("FROM DBA_OBJECTS")) {
                    if (validityError != null) return failingMetadataStatement(validityError);
                    return statusMetadataStatement(validityRows, validityParams);
                }
                if (sql.contains("FROM ALL_OBJECTS o")) {
                    return metadataStatement(tableRows);
                }
                return metadataStatement(List.of());
            }
            if ("close".equals(name)) return null;
            if ("isClosed".equals(name)) return false;
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection viewValidityJdbcFallbackConnection(
        List<String> sqls,
        List<String> validityParams,
        List<List<Object>> validityRows
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("FROM DBA_OBJECTS")) {
                    return statusMetadataStatement(validityRows, validityParams);
                }
                return failingMetadataStatement(new SQLException("no ALL_OBJECTS privilege"));
            }
            if ("getMetaData".equals(name)) {
                return proxy(DatabaseMetaData.class, (metadataMethod, metadataArgs) -> {
                    if ("getSearchStringEscape".equals(metadataMethod.getName())) {
                        return "\\";
                    }
                    if ("getTables".equals(metadataMethod.getName())) {
                        return metadataResultSet(List.of(
                            List.of("VIEW_B", "VIEW", "view comment"),
                            List.of("TABLE_A", "TABLE", "table comment")
                        ));
                    }
                    return defaultValue(metadataMethod.getReturnType());
                });
            }
            if ("close".equals(name)) return null;
            if ("isClosed".equals(name)) return false;
            return defaultValue(method.getReturnType());
        });
    }

    private static final class ScopedViewValidityFixture {
        final List<List<Object>> rows = new ArrayList<>();
        final List<List<Object>> statusRows = new ArrayList<>();
        final List<List<String>> requests = new ArrayList<>();
        boolean rawFallback;
        int failedBatch = -1;

        Connection connection() {
            return proxy(Connection.class, (method, args) -> {
                if ("prepareStatement".equals(method.getName())) {
                    String sql = (String) args[0];
                    if (sql.contains("FROM DBA_OBJECTS")) {
                        List<String> params = new ArrayList<>();
                        int batch = requests.size();
                        requests.add(params);
                        return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                            if ("setString".equals(statementMethod.getName())) {
                                int index = (Integer) statementArgs[0];
                                while (params.size() < index) params.add(null);
                                params.set(index - 1, (String) statementArgs[1]);
                            }
                            if ("executeQuery".equals(statementMethod.getName())) {
                                Assertions.assertTrue(sql.contains("OWNER = ?"), sql);
                                Assertions.assertTrue(params.size() > 1 && params.size() <= 501, params.toString());
                                Assertions.assertTrue(sql.contains("OBJECT_NAME IN ("
                                    + String.join(", ", Collections.nCopies(params.size() - 1, "?")) + ")"), sql);
                                Assertions.assertEquals(params.size(), sql.chars().filter(character -> character == '?').count());
                                for (String param : params) Assertions.assertFalse(sql.contains(param), sql);
                                if (batch == failedBatch) throw new SQLException("DBA_OBJECTS permission denied");
                                return statusResultSet(statusRows.stream()
                                    .filter(row -> params.get(0).equals(row.get(0)) && params.subList(1, params.size()).contains(row.get(1)))
                                    .toList());
                            }
                            return defaultValue(statementMethod.getReturnType());
                        });
                    }
                    if (rawFallback && sql.contains("mv.OWNER")) {
                        return failingMetadataStatement("no SYS.SYSOBJECTS privilege");
                    }
                    return metadataStatement(rows);
                }
                if ("isClosed".equals(method.getName())) return false;
                return defaultValue(method.getReturnType());
            });
        }
    }

    private static PreparedStatement statusMetadataStatement(List<List<Object>> rows, List<String> params) {
        return proxy(PreparedStatement.class, (method, args) -> {
            String name = method.getName();
            if ("setString".equals(name)) {
                params.add(String.valueOf(args[1]));
                return null;
            }
            if ("executeQuery".equals(name)) return statusResultSet(rows);
            if ("close".equals(name)) return null;
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet statusResultSet(List<List<Object>> rows) {
        int[] index = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] < rows.size();
            }
            if ("getString".equals(name)) {
                String column = String.valueOf(args[0]).toUpperCase();
                int columnIndex = switch (column) {
                    case "OWNER" -> 0;
                    case "OBJECT_NAME" -> 1;
                    case "OBJECT_TYPE" -> 2;
                    case "STATUS" -> 3;
                    default -> -1;
                };
                Object value = columnIndex < 0 ? null : rows.get(index[0]).get(columnIndex);
                return value == null ? null : String.valueOf(value);
            }
            if ("close".equals(name)) return null;
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection metadataConnectionWithIndexes(List<String> sqls) {
        return metadataConnection(
            "id comment",
            null,
            false,
            List.of(
                indexRow("IDX_USERS_NAME", "NAME", "N", "BT", 0),
                indexRow("UX_USERS_EMAIL", "EMAIL", "Y", "BT", 0),
                indexRow("IDX_USERS_GEO", "GEO", "N", "ST", 0),
                Arrays.asList("PK_USERS", "ID", "Y", "1", "BT", "1", 4, "APP", "CONS134218764")
            ),
            sqls
        );
    }

    private static Connection metadataConnectionWithDbmsMetadataError(List<String> sqls, String message) {
        return metadataConnection(
            "id comment",
            null,
            false,
            List.of(),
            sqls,
            "CREATE TABLE \"APP\".\"USERS\" (\n  \"ID\" NUMBER\n);",
            defaultColumnMetadataRows("id comment"),
            message
        );
    }

    private static Connection metadataConnection(
        String allColumnComment,
        String fallbackColumnComment,
        boolean includeMaterializedView,
        List<List<Object>> independentIndexes,
        List<String> sqls
    ) {
        return metadataConnection(allColumnComment, fallbackColumnComment, includeMaterializedView, independentIndexes, sqls, "CREATE TABLE \"APP\".\"USERS\" (\n  \"ID\" NUMBER\n);");
    }

    private static Connection metadataConnection(
        String allColumnComment,
        String fallbackColumnComment,
        boolean includeMaterializedView,
        List<List<Object>> independentIndexes,
        List<String> sqls,
        String dbmsMetadataDdl
    ) {
        return metadataConnection(
            allColumnComment,
            fallbackColumnComment,
            includeMaterializedView,
            independentIndexes,
            sqls,
            dbmsMetadataDdl,
            defaultColumnMetadataRows(allColumnComment)
        );
    }

    private static Connection metadataConnectionForColumns(List<List<Object>> columnRows) {
        return metadataConnectionForColumns(columnRows, null);
    }

    private static Connection metadataConnectionForColumns(
        List<List<Object>> columnRows,
        List<List<Object>> declaredColumnLengths
    ) {
        return metadataConnection(
            "id comment",
            null,
            false,
            List.of(),
            null,
            "CREATE TABLE \"APP\".\"USERS\" (\n  \"ID\" NUMBER\n);",
            columnRows,
            null,
            null,
            declaredColumnLengths
        );
    }

    private static Connection metadataConnection(
        String allColumnComment,
        String fallbackColumnComment,
        boolean includeMaterializedView,
        List<List<Object>> independentIndexes,
        List<String> sqls,
        String dbmsMetadataDdl,
        List<List<Object>> columnRows
    ) {
        return metadataConnection(
            allColumnComment,
            fallbackColumnComment,
            includeMaterializedView,
            independentIndexes,
            sqls,
            dbmsMetadataDdl,
            columnRows,
            null
        );
    }

    private static Connection metadataConnection(
        String allColumnComment,
        String fallbackColumnComment,
        boolean includeMaterializedView,
        List<List<Object>> independentIndexes,
        List<String> sqls,
        String dbmsMetadataDdl,
        List<List<Object>> columnRows,
        String dbmsMetadataError
    ) {
        return metadataConnection(
            allColumnComment,
            fallbackColumnComment,
            includeMaterializedView,
            independentIndexes,
            sqls,
            dbmsMetadataDdl,
            columnRows,
            dbmsMetadataError,
            null
        );
    }

    private static Connection metadataConnection(
        String allColumnComment,
        String fallbackColumnComment,
        boolean includeMaterializedView,
        List<List<Object>> independentIndexes,
        List<String> sqls,
        String dbmsMetadataDdl,
        List<List<Object>> columnRows,
        String dbmsMetadataError,
        SQLException systemIndexError
    ) {
        return metadataConnection(
            allColumnComment,
            fallbackColumnComment,
            includeMaterializedView,
            independentIndexes,
            sqls,
            dbmsMetadataDdl,
            columnRows,
            dbmsMetadataError,
            systemIndexError,
            null
        );
    }

    private static Connection metadataConnection(
        String allColumnComment,
        String fallbackColumnComment,
        boolean includeMaterializedView,
        List<List<Object>> independentIndexes,
        List<String> sqls,
        String dbmsMetadataDdl,
        List<List<Object>> columnRows,
        String dbmsMetadataError,
        SQLException systemIndexError,
        List<List<Object>> declaredColumnLengths
    ) {
        boolean[] dbmsMetadataResultOpen = {false};
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                if (dbmsMetadataResultOpen[0]) {
                    throw new AssertionError("Supplemental metadata query started before DBMS_METADATA ResultSet closed: " + sql);
                }
                if (sqls != null) {
                    sqls.add(sql);
                }
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    if (dbmsMetadataError != null) {
                        return failingMetadataStatement(dbmsMetadataError);
                    }
                    return dbmsMetadataStatement(dbmsMetadataDdl, dbmsMetadataResultOpen);
                }
                if (sql.startsWith("SELECT NAME FROM SYS.SYSOBJECTS WHERE TYPE$ = 'SCH'")) {
                    return metadataStatement(List.of(List.of("APP"), List.of("EMPTY_SCHEMA"), List.of("SYSDBA")));
                }
                if (sql.contains("SYS.SYSINDEXES")) {
                    if (systemIndexError != null) {
                        return failingMetadataStatement(systemIndexError);
                    }
                    return metadataStatement(independentIndexes);
                }
                if (sql.contains("ALL_CONS_COLUMNS")) {
                    return metadataStatement(List.of(List.of("ID")));
                }
                if (sql.contains("SYS.SYSCOLUMNS") && sql.contains("LENGTH$")) {
                    return metadataStatement(declaredColumnLengths == null ? List.of() : declaredColumnLengths);
                }
                if (sql.contains("SYS.SYSCOLUMNS")) {
                    return metadataStatement(List.of(List.of("ID")));
                }
                if (sql.contains("SELECT /*+ PARALLEL(1) */ COMMENTS")) {
                    return metadataStatement(List.of(List.of("用户示例表")));
                }
                if (sql.contains("USER_COL_COMMENTS")) {
                    return metadataStatement(fallbackColumnComment == null ? List.of() : List.of(List.of("ID", fallbackColumnComment)));
                }
                if (sql.contains("SYSCOLUMNCOMMENTS")) {
                    return metadataStatement(List.of());
                }
                if (sql.contains("FROM ALL_OBJECTS o")
                    && (sql.contains("AS TABLE_TYPE") || sql.contains("AS OBJECT_TYPE"))) {
                    List<List<Object>> rows = new ArrayList<>();
                    rows.add(Arrays.asList("USERS", "TABLE", "用户示例表"));
                    if (includeMaterializedView) {
                        rows.add(Arrays.asList("USER_SUMMARY_MV", "MATERIALIZED_VIEW", "mv comment"));
                    }
                    return metadataStatement(rows);
                }
                if (sql.contains("ALL_OBJECTS") && sql.contains("OBJECT_TYPE = 'TABLE'")) {
                    return metadataStatement(List.of(List.of("USERS", "用户示例表")));
                }
                if (sql.contains("ALL_OBJECTS") && sql.contains("OBJECT_TYPE = 'VIEW'")) {
                    return metadataStatement(
                        includeMaterializedView
                            ? List.of(Arrays.asList("USER_SUMMARY_MV", "mv comment"))
                            : List.of()
                    );
                }
                if (sql.contains("USER_MVIEWS") && sql.contains("ALL_OBJECTS")) {
                    return metadataStatement(
                        includeMaterializedView ? List.of(Arrays.asList("USER_SUMMARY_MV", "mv comment")) : List.of()
                    );
                }
                if (sql.contains("ALL_OBJECTS")) {
                    return metadataStatement(List.of());
                }
                if (sql.contains("ALL_INDEXES")) {
                    return metadataStatement(dictionaryIndexRows(independentIndexes));
                }
                if (sql.contains("ALL_TAB_COMMENTS")) {
                    List<List<Object>> rows = new ArrayList<>();
                    rows.add(List.of("USERS", "TABLE", "用户示例表"));
                    if (includeMaterializedView) {
                        rows.add(Arrays.asList("USER_SUMMARY_MV", "VIEW", "mv comment"));
                    }
                    return metadataStatement(rows);
                }
                if (sql.contains("USER_MVIEWS")) {
                    if (sql.contains("SELECT QUERY")) {
                        return metadataStatement(
                            includeMaterializedView
                                ? List.of(List.of("SELECT 1 AS ID FROM DUAL"))
                                : List.of()
                        );
                    }
                    return metadataStatement(
                        includeMaterializedView
                            ? List.of(List.of("USER_SUMMARY_MV"))
                            : List.of()
                    );
                }
                if (sql.contains("ALL_VIEWS")) {
                    return metadataStatement(List.of());
                }
                if (sql.contains("ALL_COL_COMMENTS") && !sql.contains("ALL_TAB_COLUMNS")) {
                    return metadataStatement(
                        allColumnComment == null ? List.of() : List.of(List.of("ID", allColumnComment))
                    );
                }
                if (sql.contains("ALL_TAB_COLUMNS")) {
                    return metadataStatement(columnRows);
                }
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static List<List<Object>> defaultColumnMetadataRows(String allColumnComment) {
        return List.of(Arrays.asList(
            "ID",
            "NUMBER",
            "N",
            Integer.valueOf(10),
            Integer.valueOf(0),
            Integer.valueOf(22),
            Integer.valueOf(10),
            null,
            allColumnComment
        ));
    }

    // Serves every metadata query with the same positional rows; the index metadata query is
    // the only one these tests run against it.
    private static Connection indexMetadataConnection(List<List<Object>> rows) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                return metadataStatement(rows);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static List<Object> indexRow(String name, String columns, String uniqueness, String indexType, int flags) {
        return Arrays.asList(name, columns, uniqueness, "0", indexType, "0", flags, "APP", null);
    }

    private static List<List<Object>> dictionaryIndexRows(List<List<Object>> systemRows) {
        return systemRows.stream().map(row -> Arrays.asList(
            row.get(0),
            row.get(1),
            "Y".equals(row.get(2)) ? "UNIQUE" : "NONUNIQUE",
            row.get(3),
            "ST".equals(row.get(4)) ? "SPATIAL" : "NORMAL",
            row.get(5), row.get(7), row.get(8)
        )).toList();
    }

    private static Connection catalogFallbackConnection(
        List<String> sqls,
        String systemQueryMarker,
        List<List<Object>> systemRows,
        SQLException systemError,
        String fallbackQueryMarker,
        List<List<Object>> fallbackRows
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains(systemQueryMarker)) {
                    return systemError == null
                        ? metadataStatement(systemRows)
                        : failingMetadataStatement(systemError);
                }
                if (sql.contains(fallbackQueryMarker)) {
                    return metadataStatement(fallbackRows);
                }
                throw new AssertionError("Unexpected metadata query: " + sql);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static int indexOfSql(List<String> sqls, String fragment) {
        for (int i = 0; i < sqls.size(); i++) {
            if (sqls.get(i).contains(fragment)) {
                return i;
            }
        }
        return -1;
    }

    private static PreparedStatement dbmsMetadataStatement(String ddl, boolean[] resultOpen) {
        List<String> params = new ArrayList<>();
        return proxy(PreparedStatement.class, (method, args) -> {
            String name = method.getName();
            if ("executeQuery".equals(name)) {
                String objectType = params.isEmpty() ? "" : params.get(0);
                if ("INDEX".equals(objectType)) {
                    throw new AssertionError("Dameng table DDL should generate index DDL from metadata");
                }
                resultOpen[0] = true;
                return metadataResultSet(
                    List.of(List.of(new LongText(ddl, ddl.substring(0, Math.min(ddl.length(), 64))))),
                    () -> resultOpen[0] = false
                );
            }
            if ("setString".equals(name)) {
                int index = ((Integer) args[0]) - 1;
                while (params.size() <= index) {
                    params.add("");
                }
                params.set(index, String.valueOf(args[1]));
                return null;
            }
            if ("close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static void setConnectedUsername(DamengAgent agent, String username) {
        try {
            Field field = DamengAgent.class.getDeclaredField("connectedUsername");
            field.setAccessible(true);
            field.set(agent, username);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("Unable to set connected username", e);
        }
    }

    private static void setLegacyJdbcMetadata(DamengAgent agent, boolean value) {
        try {
            Field field = DamengAgent.class.getDeclaredField("legacyJdbcMetadata");
            field.setAccessible(true);
            field.set(agent, value);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("Unable to set legacy JDBC metadata mode", e);
        }
    }

    private static Connection versionConnection(int majorVersion, String productVersion) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> switch (method.getName()) {
            case "getDatabaseMajorVersion" -> majorVersion;
            case "getDatabaseProductVersion" -> productVersion;
            default -> defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? metadata : defaultValue(method.getReturnType())
        );
    }

    private static Connection legacyMetadataConnection(List<String> calls) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getSchemas":
                    calls.add("getSchemas");
                    return metadataResultSet(List.of(List.of("SYSDBA"), List.of("DBX_TEST")));
                case "getTableTypes":
                    return metadataResultSet(List.of(List.of("", "TABLE", "")));
                case "getTables":
                    Assertions.assertNull(args[3], "DM6 JDBC rejects non-null getTables types");
                    calls.add("getTables:" + args[1]);
                    return metadataResultSet(List.of(List.of("CONNECTION_SMOKE", "TABLE", "smoke table")));
                case "getSearchStringEscape":
                    return "\\";
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, (method, args) -> {
            if ("getMetaData".equals(method.getName())) {
                return metadata;
            }
            if ("prepareStatement".equals(method.getName())) {
                throw new AssertionError("Legacy metadata mode must not query DM8 catalog views: " + args[0]);
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection objectSourceConnection(List<String> params, String source) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                return metadataStatement(List.of(List.of(source)), params);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection getDdlResultWithCatalogConnection(
        List<String> sqls,
        String getDdlSource,
        List<List<Object>> allSourceRows
    ) {
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    return metadataStatement(List.of(Arrays.asList((Object) getDdlSource)));
                }
                if (sql.contains("FROM ALL_SOURCE")) {
                    return metadataStatement(allSourceRows);
                }
                if (sql.contains("SYS.SYSTEXTS")) {
                    return metadataStatement(List.of());
                }
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    /** 模拟 DM 实例未安装 DBMS_METADATA 系统包时的典型错误（[‑2207]/[‑3325]）。 */
    private static SQLException missingDbmsMetadataPackageError() {
        return new SQLException(
            "[-2207]:无法解析的成员访问表达式[SF_DBMS_METADATA_RETURN_DDL]\n"
                + "[-3325]:包/对象[DBMS_METADATA]解析失败",
            "22000",
            -3325
        );
    }

    /** 模拟系统字典视图（ALL_SOURCE / SYS.SYSTEXTS 等）不存在的错误。 */
    private static SQLException missingCatalogViewError(String view) {
        return new SQLException("表或视图不存在: " + view, "42000", -2106);
    }

    /**
     * DBMS_METADATA 失败时走系统字典降级的连接：ALL_VIEWS/ALL_TRIGGERS/ALL_SEQUENCES
     * 固定返回一行样例数据；ALL_SOURCE / SYS.SYSTEXTS 的行与错误可通过参数定制。
     */
    private static Connection catalogFallbackConnection(
        SQLException dbmsMetadataError,
        List<String> sqls,
        List<List<Object>> allSourceRows,
        SQLException allSourceError,
        List<List<Object>> systemTextRows,
        SQLException systemTextError
    ) {
        return catalogFallbackConnection(
            dbmsMetadataError, sqls, allSourceRows, allSourceError, systemTextRows, systemTextError, null);
    }

    private static Connection catalogFallbackConnection(
        SQLException dbmsMetadataError,
        List<String> sqls,
        List<List<Object>> allSourceRows,
        SQLException allSourceError,
        List<List<Object>> systemTextRows,
        SQLException systemTextError,
        List<String> boundSystemTextValues
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                if (sqls != null) {
                    sqls.add(sql);
                }
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    if (dbmsMetadataError != null) {
                        return failingMetadataStatement(dbmsMetadataError);
                    }
                    return metadataStatement(List.of(List.of("CREATE OR REPLACE PROCEDURE placeholder")));
                }
                if (sql.contains("FROM ALL_SOURCE")) {
                    if (allSourceError != null) {
                        return failingMetadataStatement(allSourceError);
                    }
                    return metadataStatement(allSourceRows);
                }
                if (sql.contains("SYS.SYSTEXTS")) {
                    if (systemTextError != null) {
                        return failingMetadataStatement(systemTextError);
                    }
                    if (boundSystemTextValues == null) {
                        return metadataStatement(systemTextRows);
                    }
                    return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                        if ("setString".equals(statementMethod.getName())) {
                            boundSystemTextValues.add((String) statementArgs[1]);
                            return null;
                        }
                        if ("executeQuery".equals(statementMethod.getName())) {
                            return metadataResultSet(systemTextRows);
                        }
                        if ("close".equals(statementMethod.getName())) {
                            return null;
                        }
                        return defaultValue(statementMethod.getReturnType());
                    });
                }
                if (sql.contains("FROM ALL_VIEWS")) {
                    return metadataStatement(List.of(List.of("SELECT 1 AS ID FROM DUAL")));
                }
                if (sql.contains("FROM ALL_TRIGGERS")) {
                    return metadataStatement(List.of(List.of("CREATE TRIGGER \"APP\".\"TRG_USERS\" BEFORE INSERT ON \"APP\".\"USERS\" BEGIN NULL; END;")));
                }
                if (sql.contains("FROM ALL_SEQUENCES")) {
                    return metadataStatement(List.of(List.of("1", "9999999999", "5", "N", "N", "20")));
                }
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection typedRoutineFallbackConnection(
        SQLException dbmsMetadataError,
        List<String> sqls,
        List<List<Object>> allSourceRows,
        SQLException allSourceError,
        List<List<Object>> systemTextRows,
        String info1
    ) {
        int[] allSourceQueryCount = {0};
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("DBMS_METADATA.GET_DDL")) {
                    return failingMetadataStatement(dbmsMetadataError);
                }
                if (sql.contains("SELECT o.INFO1")) {
                    return metadataStatement(List.of(List.of(info1)));
                }
                if (sql.contains("FROM ALL_SOURCE")) {
                    if (allSourceError != null) {
                        return failingMetadataStatement(allSourceError);
                    }
                    return metadataStatement(allSourceQueryCount[0]++ == 0 ? allSourceRows : List.of());
                }
                if (sql.contains("SYS.SYSTEXTS")) {
                    return metadataStatement(systemTextRows);
                }
                return metadataStatement(List.of());
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection restrictedCrossOwnerMetadataConnection(List<String> sqls) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("SYS.SYSOBJECTS materialized_view")) {
                    return failingMetadataStatement("no SYS.SYSOBJECTS privilege");
                }
                if (sql.contains("DBMS_METADATA.GET_DDL('MATERIALIZED_VIEW'")) {
                    throw new AssertionError("Metadata listing must not probe materialized views one object at a time: " + sql);
                }
                if (sql.contains("FROM ALL_DEPENDENCIES")) {
                    return metadataStatement(List.of(
                        Arrays.asList("SALES_MV", "MATERIALIZED_VIEW", "materialized view"),
                        Arrays.asList("SALES_VIEW", "VIEW", "regular view")
                    ));
                }
                if (sql.contains("FROM ALL_OBJECTS o")) {
                    return metadataStatement(List.of(
                        Arrays.asList("SALES_MV", "VIEW", "materialized view"),
                        Arrays.asList("SALES_VIEW", "VIEW", "regular view")
                    ));
                }
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection advancedTableConnection(List<String> sqls, int[] jdbcMetadataCalls) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                return metadataStatement(List.of(List.of("USERS", "TABLE", "用户示例表")));
            }
            if ("getMetaData".equals(name)) {
                jdbcMetadataCalls[0] += 1;
                return jdbcTableMetadata(new ArrayList<>(), List.of(), null);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection restrictedTableConnection(
        List<String> sqls,
        List<String> jdbcMetadataCalls,
        List<List<Object>> rows,
        SQLException jdbcMetadataError,
        String catalogError
    ) {
        return restrictedTableConnection(
            sqls,
            jdbcMetadataCalls,
            rows,
            jdbcMetadataError,
            new SQLException(catalogError)
        );
    }

    private static Connection restrictedTableConnection(
        List<String> sqls,
        List<String> jdbcMetadataCalls,
        List<List<Object>> rows,
        SQLException jdbcMetadataError,
        SQLException catalogError
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                return catalogError == null ? metadataStatement(List.of()) : failingMetadataStatement(catalogError);
            }
            if ("getMetaData".equals(name)) {
                return jdbcTableMetadata(jdbcMetadataCalls, rows, jdbcMetadataError);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static DatabaseMetaData jdbcTableMetadata(
        List<String> calls,
        List<List<Object>> rows,
        SQLException failure
    ) {
        return proxy(DatabaseMetaData.class, (method, args) -> {
            String name = method.getName();
            if ("getSearchStringEscape".equals(name)) {
                return "\\";
            }
            if ("getTables".equals(name)) {
                calls.add(
                    "catalog=" + args[0]
                        + ",schema=" + args[1]
                        + ",table=" + args[2]
                        + ",types=" + args[3]
                );
                if (failure != null) {
                    throw failure;
                }
                return metadataResultSet(rows);
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection restrictedSchemaConnection(
        List<String> sqls,
        List<String> jdbcMetadataCalls,
        SQLException jdbcMetadataError
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("SYS.SYSOBJECTS")) {
                    return failingMetadataStatement("no SYS.SYSOBJECTS privilege");
                }
                throw new AssertionError("Unexpected SQL: " + sql);
            }
            if ("getMetaData".equals(name)) {
                return jdbcSchemaMetadata(jdbcMetadataCalls, jdbcMetadataError);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static DatabaseMetaData jdbcSchemaMetadata(List<String> calls, SQLException failure) {
        return proxy(DatabaseMetaData.class, (method, args) -> {
            if ("getSchemas".equals(method.getName())) {
                calls.add("getSchemas");
                if (failure != null) {
                    throw failure;
                }
                return metadataResultSet(List.of(
                    List.of("REPORTING_ARCHIVE"),
                    List.of("APP"),
                    List.of("REPORTING"),
                    List.of("SYSDBA"),
                    List.of("APP")
                ));
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection databaseListConnection(
        List<String> sqls,
        String catalogError,
        SQLException usersError
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                sqls.add(sql);
                if (sql.contains("SYS.SYSOBJECTS")) {
                    if (catalogError != null) {
                        return failingMetadataStatement(catalogError);
                    }
                    return metadataStatement(List.of(List.of("APP"), List.of("E2E_NORMAL"), List.of("SYSDBA")));
                }
                if (sql.contains("ALL_USERS")) {
                    if (usersError != null) {
                        return failingMetadataStatement(usersError);
                    }
                    return metadataStatement(List.of(List.of("E2E_NORMAL")));
                }
                throw new AssertionError("Unexpected SQL: " + sql);
            }
            if ("getMetaData".equals(name)) {
                throw new AssertionError("listDatabases must not fall back to JDBC metadata getSchemas");
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection schemaConnection(List<String> params) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                return metadataStatement(List.of(List.of("APP"), List.of("SYSDBA")), params);
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement failingMetadataStatement(String message) {
        return failingMetadataStatement(new SQLException(message));
    }

    private static PreparedStatement failingMetadataStatement(SQLException error) {
        return proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                throw error;
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    /**
     * 触发器字典查询连接：第一次 FROM ALL_TRIGGERS 查询可按需失败（旧版本缺列/视图不可读），
     * 之后的查询返回按列名裁剪的样例行。列名不在 {@code columns} 中时 findColumn 抛错，
     * 用于验证「缺列只丢字段、不丢整个触发器列表」。
     */
    private static Connection triggerCatalogConnection(
        List<String> sqls,
        List<String> columns,
        List<List<String>> rows,
        SQLException firstQueryError
    ) {
        int[] queryCount = {0};
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                if (sqls != null) {
                    sqls.add(sql);
                }
                if (sql.contains("FROM ALL_TRIGGERS")) {
                    if (firstQueryError != null && queryCount[0]++ == 0) {
                        return failingMetadataStatement(firstQueryError);
                    }
                    return triggerMetadataStatement(columns, rows);
                }
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement triggerMetadataStatement(List<String> columns, List<List<String>> rows) {
        return proxy(PreparedStatement.class, (method, args) -> {
            String name = method.getName();
            if ("executeQuery".equals(name)) {
                return triggerMetadataResultSet(columns, rows);
            }
            if ("setString".equals(name) || "close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet triggerMetadataResultSet(List<String> columns, List<List<String>> rows) {
        int[] index = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] < rows.size();
            }
            if ("findColumn".equals(name)) {
                int column = columns.indexOf(((String) args[0]).toUpperCase());
                if (column < 0) {
                    throw new SQLException("无效的列名: " + args[0], "42000", -2206);
                }
                return column + 1;
            }
            if (("getString".equals(name) || "getObject".equals(name)) && args[0] instanceof Integer columnIndex) {
                List<String> row = rows.get(index[0]);
                return columnIndex - 1 < row.size() ? row.get(columnIndex - 1) : null;
            }
            if ("getLong".equals(name)) return Long.parseLong(rows.get(index[0]).get((Integer) args[0] - 1));
            if ("getMetaData".equals(name)) return proxy(ResultSetMetaData.class, (metadataMethod, values) -> switch (metadataMethod.getName()) {
                case "getColumnCount" -> columns.size();
                case "getColumnLabel" -> columns.get((Integer) values[0] - 1);
                default -> defaultValue(metadataMethod.getReturnType());
            });
            if ("close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection exactTriggerConnection(List<String> calls, String scope, String ddl, SQLException sourceError) {
        List<String> columns = List.of("OWNER", "TRIGGER_NAME", "TRIGGERING_EVENT", "TRIGGER_TYPE", "STATUS", "TABLE_OWNER", "TABLE_NAME", "BASE_OBJECT_TYPE", "TRIGGER_BODY", "DBX_TRIGGER_OBJECT_MARKER", "OWNER", "OBJECT_NAME", "OBJECT_ID", "LAST_DDL_TIME", "STATUS");
        List<List<String>> rows = List.of(Arrays.asList(" Owner ", " Trigger ", scope.equals("TIMER") ? "TIMER" : "INSERT", "BEFORE EACH ROW", "DISABLED", " Parent Owner ",
            List.of("TABLE", "VIEW").contains(scope) ? " Parent " : null, scope.equals("TIMER") ? "DATABASE" : scope, "BEGIN NULL; END;", " Trigger ", " Owner ", " Trigger ", "9007199254740993", "2026-10-21 08:00:00", "INVALID"));
        return proxy(Connection.class, (method, args) -> {
            if (method.getName().equals("getMetaData")) return proxy(DatabaseMetaData.class, (metadataMethod, values) ->
                metadataMethod.getName().equals("getDatabaseProductVersion") ? "8.1.5" : defaultValue(metadataMethod.getReturnType()));
            if (method.getName().equals("prepareStatement")) {
                String sql = (String) args[0]; calls.add(sql);
                return proxy(PreparedStatement.class, (statementMethod, values) -> {
                    if (statementMethod.getName().equals("setString")) { calls.add("bind:" + values[0] + "=" + values[1]); return null; }
                    if (statementMethod.getName().equals("executeQuery")) {
                        if (sql.contains("FROM ALL_TRIGGERS")) return triggerMetadataResultSet(columns, rows);
                        if (sql.contains("DBMS_METADATA.GET_DDL")) {
                            if (sourceError != null) throw sourceError;
                            return metadataResultSet(List.of(List.of(new LongText(ddl, ddl.substring(0, Math.min(64, ddl.length()))))));
                        }
                        if (sql.contains("FROM ALL_ERRORS")) return triggerMetadataResultSet(List.of("SEQUENCE", "LINE", "POSITION", "TEXT", "ATTRIBUTE"), List.of(List.of("1", "4", "7", "Missing procedure", "ERROR")));
                        if (sql.contains("FROM ALL_SOURCE")) return metadataResultSet(List.of());
                        if (sql.contains("FROM ALL_OBJECTS o")) return metadataResultSet(List.of(List.of(" Trigger ", "TRIGGER", "")));
                        throw new AssertionError("Unexpected exact trigger query: " + sql);
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
            }
            return defaultValue(method.getReturnType());
        });
    }

    // Serves the session-schema probe, records every first bound parameter (the OWNER of the
    // metadata queries under test) and answers the column/table queries these tests assert on.
    private static Connection sessionSchemaConnection(
        String currentSchema,
        List<String> sessionQueries,
        List<String> boundOwners
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("createStatement".equals(name)) {
                return proxy(Statement.class, (statementMethod, statementArgs) -> {
                    String statementName = statementMethod.getName();
                    if ("executeQuery".equals(statementName)) {
                        String sql = (String) statementArgs[0];
                        sessionQueries.add(sql);
                        if (sql.contains("SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')")) {
                            if (currentSchema == null) {
                                throw new SQLException("SYS_CONTEXT is not supported");
                            }
                            return metadataResultSet(List.of(List.of(currentSchema)));
                        }
                        return metadataResultSet(List.of());
                    }
                    if ("close".equals(statementName)) {
                        return null;
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
            }
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                if (sql.contains("ALL_TAB_COLUMNS")) {
                    return ownerRecordingStatement(defaultColumnMetadataRows("id comment"), boundOwners);
                }
                if (sql.contains("ALL_OBJECTS") && sql.contains("ALL_TAB_COMMENTS")) {
                    return ownerRecordingStatement(List.of(Arrays.asList("USERS", "TABLE", "用户示例表")), boundOwners);
                }
                return metadataStatement(List.of());
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement ownerRecordingStatement(List<List<Object>> rows, List<String> owners) {
        return proxy(PreparedStatement.class, (method, args) -> {
            String name = method.getName();
            if ("executeQuery".equals(name)) {
                return metadataResultSet(rows);
            }
            if (("setString".equals(name) || "setObject".equals(name)) && Integer.valueOf(1).equals(args[0])) {
                owners.add(args[1] == null ? null : String.valueOf(args[1]));
                return null;
            }
            if ("setString".equals(name) || "setObject".equals(name)) {
                return null;
            }
            if ("close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement metadataStatement(List<List<Object>> rows) {
        return metadataStatement(rows, null);
    }

    private static PreparedStatement metadataStatement(List<List<Object>> rows, List<String> params) {
        return proxy(PreparedStatement.class, (method, args) -> {
            String name = method.getName();
            if ("executeQuery".equals(name)) {
                return metadataResultSet(rows);
            }
            if ("setString".equals(name)) {
                if (params != null) {
                    params.add(String.valueOf(args[1]));
                }
                return null;
            }
            if ("close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet metadataResultSet(List<List<Object>> rows) {
        return metadataResultSet(rows, () -> {});
    }

    private static ResultSet metadataResultSet(List<List<Object>> rows, Runnable onClose) {
        int[] index = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] < rows.size();
            }
            if ("getString".equals(name)) {
                if (args[0] instanceof Integer columnIndex) {
                    Object value = rows.get(index[0]).get(columnIndex - 1);
                    if (value instanceof LongText longText) {
                        return longText.truncated;
                    }
                    return value == null ? null : value.toString();
                }
                return switch (((String) args[0]).toUpperCase()) {
                    case "TABLE_NAME", "OBJECT_NAME" -> string(rows, index[0], 0);
                    case "TABLE_SCHEM" -> string(rows, index[0], rows.get(index[0]).size() == 4 ? 2 : 0);
                    case "TABLE_TYPE", "OBJECT_TYPE" -> string(rows, index[0], 1);
                    case "COLUMN_NAME" -> string(rows, index[0], 0);
                    case "DATA_TYPE" -> string(rows, index[0], 1);
                    case "NULLABLE" -> string(rows, index[0], 2);
                    case "DATA_DEFAULT" -> null;
                    case "CHAR_USED" -> string(rows, index[0], 7);
                    case "COMMENTS", "COMMENT$", "REMARKS" -> string(rows, index[0], rows.get(index[0]).size() - 1);
                    case "COLNAME" -> string(rows, index[0], 0);
                    case "MIN_VALUE" -> string(rows, index[0], 0);
                    case "MAX_VALUE" -> string(rows, index[0], 1);
                    case "INCREMENT_BY" -> string(rows, index[0], 2);
                    case "CYCLE_FLAG" -> string(rows, index[0], 3);
                    case "ORDER_FLAG" -> string(rows, index[0], 4);
                    case "CACHE_SIZE" -> string(rows, index[0], 5);
                    default -> null;
                };
            }
            if ("getInt".equals(name) && args[0] instanceof Integer columnIndex) {
                Object value = rows.get(index[0]).get(columnIndex - 1);
                return value instanceof Number number ? number.intValue() : Integer.parseInt(String.valueOf(value));
            }
            if ("getCharacterStream".equals(name) && args[0] instanceof Integer columnIndex) {
                Object value = rows.get(index[0]).get(columnIndex - 1);
                if (value instanceof LongText longText) {
                    return new StringReader(longText.full);
                }
            }
            if ("getObject".equals(name)) {
                return switch (((String) args[0]).toUpperCase()) {
                    case "DATA_PRECISION" -> rows.get(index[0]).get(3);
                    case "DATA_SCALE" -> rows.get(index[0]).get(4);
                    case "DATA_LENGTH" -> rows.get(index[0]).get(5);
                    case "CHAR_LENGTH" -> rows.get(index[0]).get(6);
                    default -> null;
                };
            }
            if ("close".equals(name)) {
                onClose.run();
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    @Test
    void listsPartitionsAndSubpartitionsReadingLongHighValueFirst() {
        DamengAgent agent = new DamengAgent();
        List<String> executedSqls = new ArrayList<>();
        List<String> readColumns = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, partitionMetadataConnection(
            executedSqls,
            readColumns,
            "APP",
            null,
            null
        ));

        List<PartitionInfo> partitions = agent.listPartitions("APP", "SALES");
        List<PartitionInfo> subpartitions = agent.listSubpartitions("APP", "SALES");

        Assertions.assertEquals(2, partitions.size());
        Assertions.assertEquals(new PartitionInfo("P2025", 1, "DATETIME'2026-01-01 00:00:00'", "RANGE", "\"SALE_DATE\", \"REGION\""), partitions.get(0));
        Assertions.assertEquals(new PartitionInfo("PMAX", 2, "MAXVALUE", "RANGE", "\"SALE_DATE\", \"REGION\""), partitions.get(1));
        Assertions.assertEquals(2, subpartitions.size());
        Assertions.assertEquals(new PartitionInfo("P2025_SP1", 1, "'EAST'", "LIST", "\"TENANT\""), subpartitions.get(0));
        Assertions.assertEquals(new PartitionInfo("P2025_SP2", 2, "DEFAULT", "LIST", "\"TENANT\""), subpartitions.get(1));
        Assertions.assertEquals("HIGH_VALUE", readColumns.get(0), readColumns.toString());
        Assertions.assertTrue(executedSqls.stream().anyMatch(sql -> sql.contains("ALL_TAB_PARTITIONS")), executedSqls.toString());
        Assertions.assertTrue(executedSqls.stream().anyMatch(sql -> sql.contains("ALL_TAB_SUBPARTITIONS")), executedSqls.toString());
    }

    @Test
    void resolvesBlankSchemaBeforeListingPartitionsAndExposesViaRpc() {
        DamengAgent agent = new DamengAgent();
        List<String> executedSqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, partitionMetadataConnection(
            executedSqls,
            new ArrayList<>(),
            "APP",
            null,
            null
        ));

        JsonObject request = new JsonObject();
        request.addProperty("id", 7);
        request.addProperty("method", AgentProtocol.METHOD_LIST_PARTITIONS);
        request.add("params", JsonParser.parseString("{\"schema\":\"\",\"table\":\"SALES\"}"));
        JsonObject response = JsonParser.parseString(AgentRpcTestSupport.handleRequest(agent, request.toString())).getAsJsonObject();

        Assertions.assertFalse(response.has("error"), response.toString());
        Assertions.assertEquals(2, response.getAsJsonArray("result").size());
        Assertions.assertEquals("P2025", response.getAsJsonArray("result").get(0).getAsJsonObject().get("name").getAsString());
        Assertions.assertTrue(executedSqls.stream().anyMatch(sql -> sql.contains("SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')")), executedSqls.toString());
    }

    @Test
    void fallsBackToUserPartitionViewsWhenAllViewsAreDeniedForOwnSchema() {
        DamengAgent agent = new DamengAgent();
        setConnectedUsername(agent, "APP");
        List<String> executedSqls = new ArrayList<>();
        SQLException permissionDenied = new SQLException("权限不足", "28000", -5669);
        TestSupport.setPrivateConnection(agent, partitionMetadataConnection(
            executedSqls,
            new ArrayList<>(),
            "APP",
            permissionDenied,
            null
        ));

        List<PartitionInfo> partitions = agent.listPartitions("APP", "SALES");
        List<PartitionInfo> subpartitions = agent.listSubpartitions("APP", "SALES");

        Assertions.assertEquals(List.of("P2025", "PMAX"), partitions.stream().map(PartitionInfo::name).toList());
        Assertions.assertEquals("\"SALE_DATE\", \"REGION\"", partitions.get(0).partition_key());
        Assertions.assertEquals(List.of("P2025_SP1", "P2025_SP2"), subpartitions.stream().map(PartitionInfo::name).toList());
        Assertions.assertTrue(executedSqls.stream().anyMatch(sql -> sql.contains("USER_TAB_PARTITIONS")), executedSqls.toString());
        Assertions.assertTrue(executedSqls.stream().anyMatch(sql -> sql.contains("USER_TAB_SUBPARTITIONS")), executedSqls.toString());
    }

    @Test
    void returnsEmptyPartitionsWhenAllViewsAreDeniedForAnotherSchema() {
        DamengAgent agent = new DamengAgent();
        setConnectedUsername(agent, "OTHER_USER");
        List<String> executedSqls = new ArrayList<>();
        SQLException missingView = new SQLException("无效的表或视图名[ALL_TAB_PARTITIONS]", "42000", -2106);
        TestSupport.setPrivateConnection(agent, partitionMetadataConnection(
            executedSqls,
            new ArrayList<>(),
            "OTHER_USER",
            missingView,
            null
        ));

        Assertions.assertTrue(agent.listPartitions("APP", "SALES").isEmpty());
        Assertions.assertTrue(executedSqls.stream().noneMatch(sql -> sql.contains("USER_TAB_PARTITIONS")), executedSqls.toString());
    }

    @Test
    void propagatesConnectionErrorsAndSkipsLegacyDm6Partitions() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, partitionMetadataConnection(
            new ArrayList<>(),
            new ArrayList<>(),
            "APP",
            new SQLNonTransientConnectionException("connection closed", "08003"),
            null
        ));

        Assertions.assertThrows(RuntimeException.class, () -> agent.listPartitions("APP", "SALES"));

        List<String> legacySqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, partitionMetadataConnection(legacySqls, new ArrayList<>(), "APP", null, null));
        setLegacyJdbcMetadata(agent, true);
        Assertions.assertTrue(agent.listPartitions("APP", "SALES").isEmpty());
        Assertions.assertTrue(agent.listSubpartitions("APP", "SALES").isEmpty());
        Assertions.assertTrue(legacySqls.isEmpty(), legacySqls.toString());
    }

    private static Connection partitionMetadataConnection(
        List<String> executedSqls,
        List<String> readColumns,
        String currentSchema,
        SQLException allViewsError,
        SQLException userViewsError
    ) {
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("isClosed".equals(name)) {
                return false;
            }
            if ("createStatement".equals(name)) {
                return proxy(Statement.class, (stmtMethod, stmtArgs) -> {
                    if ("executeQuery".equals(stmtMethod.getName())) {
                        String sql = (String) stmtArgs[0];
                        executedSqls.add(sql);
                        return singleColumnResultSet(currentSchema == null ? List.of() : List.of(currentSchema));
                    }
                    return defaultValue(stmtMethod.getReturnType());
                });
            }
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                executedSqls.add(sql);
                List<String> bound = new ArrayList<>();
                return proxy(PreparedStatement.class, (stmtMethod, stmtArgs) -> {
                    String stmtName = stmtMethod.getName();
                    if ("setString".equals(stmtName)) {
                        bound.add((String) stmtArgs[1]);
                        return null;
                    }
                    if ("executeQuery".equals(stmtName)) {
                        if (allViewsError != null && (sql.contains("ALL_TAB_PARTITIONS")
                            || sql.contains("ALL_TAB_SUBPARTITIONS")
                            || sql.contains("ALL_PART_KEY_COLUMNS")
                            || sql.contains("ALL_SUBPART_KEY_COLUMNS"))) {
                            throw allViewsError;
                        }
                        if (userViewsError != null && (sql.contains("USER_TAB_PARTITIONS")
                            || sql.contains("USER_TAB_SUBPARTITIONS"))) {
                            throw userViewsError;
                        }
                        if (sql.contains("_PART_KEY_COLUMNS")) {
                            return singleColumnResultSet(List.of("SALE_DATE", "REGION"));
                        }
                        if (sql.contains("_SUBPART_KEY_COLUMNS")) {
                            return singleColumnResultSet(List.of("TENANT"));
                        }
                        if (sql.contains("_TAB_PARTITIONS")) {
                            return partitionRowsResultSet(
                                List.of(
                                    List.of(new LongText("DATETIME'2026-01-01 00:00:00'", "TRUNCATED"), "P2025", 1, "RANGE"),
                                    List.of(new LongText("MAXVALUE", "TRUNCATED"), "PMAX", 2, "RANGE")
                                ),
                                readColumns
                            );
                        }
                        if (sql.contains("_TAB_SUBPARTITIONS")) {
                            return partitionRowsResultSet(
                                List.of(
                                    List.of(new LongText("'EAST'", "TRUNCATED"), "P2025_SP1", 1, "LIST"),
                                    List.of(new LongText("DEFAULT", "TRUNCATED"), "P2025_SP2", 2, "LIST")
                                ),
                                readColumns
                            );
                        }
                        return singleColumnResultSet(List.of());
                    }
                    return defaultValue(stmtMethod.getReturnType());
                });
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet singleColumnResultSet(List<String> values) {
        int[] index = { -1 };
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] < values.size();
            }
            if ("getString".equals(name)) {
                return values.get(index[0]);
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet partitionRowsResultSet(List<List<Object>> rows, List<String> readColumns) {
        int[] index = { -1 };
        boolean[] otherColumnRead = { false };
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                otherColumnRead[0] = false;
                return index[0] < rows.size();
            }
            if ("getString".equals(name)) {
                String col = String.valueOf(args[0]).toUpperCase();
                readColumns.add(col);
                if ("HIGH_VALUE".equals(col)) {
                    Object raw = rows.get(index[0]).get(0);
                    if (raw instanceof LongText longText) {
                        return otherColumnRead[0] ? longText.truncated : longText.full;
                    }
                    return raw == null ? null : raw.toString();
                }
                otherColumnRead[0] = true;
                return switch (col) {
                    case "NAME" -> string(rows, index[0], 1);
                    case "PARTITION_TYPE" -> string(rows, index[0], 3);
                    default -> null;
                };
            }
            if ("getInt".equals(name)) {
                otherColumnRead[0] = true;
                return ((Number) rows.get(index[0]).get(2)).intValue();
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static String string(List<List<Object>> rows, int rowIndex, int columnIndex) {
        Object value = rows.get(rowIndex).get(columnIndex);
        if (value instanceof LongText longText) {
            return longText.full;
        }
        return value == null ? null : value.toString();
    }

    private static final class LongText {
        private final String full;
        private final String truncated;

        private LongText(String full, String truncated) {
            this.full = full;
            this.truncated = truncated;
        }
    }

    @SuppressWarnings("unchecked")
    private static <T> T proxy(Class<T> type, MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                return handler.handle(method, args);
            }
        };
        return (T) Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler);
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
        Object handle(Method method, Object[] args) throws Throwable;
    }
}

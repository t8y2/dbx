package com.dbx.agent.gbase8s;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.DdlBuilder;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.TableInfo;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;

class Gbase8sAgentTest {
    @Test
    void tableDdlKeepsThePrecisionOfMoney() {
        Assertions.assertTrue(new Gbase8sAgent().moneyTakesPrecision());
    }

    @Test
    void mapsMysqlCompatExtendedColumnTypes() {
        Assertions.assertEquals("BIGINT UNSIGNED", Gbase8sAgent.mapColType(66));
        Assertions.assertEquals("TINYINT", Gbase8sAgent.mapColType(67));
        Assertions.assertEquals("MEDIUMINT", Gbase8sAgent.mapColType(68));
        Assertions.assertEquals("BIT", Gbase8sAgent.mapColType(69));
        // Nullable flag bits above the base type must not change the mapping.
        Assertions.assertEquals("BIGINT UNSIGNED", Gbase8sAgent.mapColType(66 + 256));
        Assertions.assertEquals("BIGINT", Gbase8sAgent.mapColType(43));
        Assertions.assertEquals("UNKNOWN(99)", Gbase8sAgent.mapColType(99));
    }

    @Test
    void declaresGbase8sProfile() {
        Gbase8sAgent agent = new Gbase8sAgent();

        Assertions.assertEquals("com.gbasedbt.jdbc.Driver", agent.getProfile().getDriverClass());
        Assertions.assertEquals("jdbc:gbasedbt-sqli://{host}:{port}/{database}:GBASEDBTSERVER=gbase8s", agent.getProfile().getUrlTemplate());
        Assertions.assertEquals(9088, agent.getProfile().getDefaultPort());
        Assertions.assertTrue(agent.getProfile().getSkipExecutionContext());
        Assertions.assertFalse(agent.supportsConnectionPooling());
    }

    @Test
    void buildsGbase8sJdbcUrlWithExplicitServerAndLocaleParameters() {
        String url = Gbase8sAgent.buildUrl(
            new ConnectParams(
                "172.26.128.159",
                20013,
                "testdb",
                "",
                "",
                "GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8;DB_LOCALE=zh_cn.utf8",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://172.26.128.159:20013/testdb:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8;DB_LOCALE=zh_cn.utf8",
            url
        );
    }

    @Test
    void fallsBackToHostAsGbaseServerWhenNoExplicitServerIsConfigured() {
        String url = Gbase8sAgent.buildUrl(
            new ConnectParams(
                "gbase-host",
                9088,
                "sysmaster",
                "",
                "",
                "",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://gbase-host:9088/sysmaster:GBASEDBTSERVER=gbase-host",
            url
        );
    }

    @Test
    void fallsBackToGbaseServerNameWhenHostIsAnIpAddress() {
        String url = Gbase8sAgent.buildUrl(
            new ConnectParams(
                "172.26.128.159",
                0,
                "sysmaster",
                "",
                "",
                "",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://172.26.128.159:9088/sysmaster:GBASEDBTSERVER=gbase8s",
            url
        );
    }

    @Test
    void usesConnectionStringWhenConfigured() {
        String url = Gbase8sAgent.buildUrl(
            new ConnectParams(
                "ignored",
                0,
                "",
                "",
                "",
                "",
                "jdbc:gbasedbt-sqli://db.example.com:20013/app:GBASEDBTSERVER=gbase01",
                false
            )
        );

        Assertions.assertEquals("jdbc:gbasedbt-sqli://db.example.com:20013/app:GBASEDBTSERVER=gbase01", url);
    }

    @Test
    void rewritesDatabaseAndLocaleInCustomConnectionStringWhenTargetDatabaseIsRequested() {
        String switched = Gbase8sAgent.buildUrl(
            new ConnectParams(
                "ignored",
                0,
                "DB_A",
                "",
                "",
                "",
                "jdbc:gbasedbt-sqli://db.example.com:20013/DB_DEFAULT:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_CN.utf8;DB_LOCALE=zh_CN.utf8",
                false
            )
        );
        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://db.example.com:20013/DB_A:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_CN.utf8;DB_LOCALE=zh_CN.utf8",
            switched
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://db.example.com:20013/DB_A:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=en_US.819;DB_LOCALE=en_US.819",
            Gbase8sAgent.overrideConnectionStringLocale(switched, "en_US.819")
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://db.example.com:20013/DB_A:GBASEDBTSERVER=gbase01",
            Gbase8sAgent.replaceDatabaseInConnectionString(
                "jdbc:gbasedbt-sqli://db.example.com:20013:GBASEDBTSERVER=gbase01",
                "DB_A"
            )
        );

        Assertions.assertThrows(
            IllegalArgumentException.class,
            () -> Gbase8sAgent.replaceDatabaseInConnectionString(
                "jdbc:gbasedbt-sqli://db.example.com:20013/DB_DEFAULT:GBASEDBTSERVER=gbase01",
                "DB_A:GBASEDBTSERVER=evil"
            )
        );
    }

    @Test
    void buildsSysmasterUrlWithoutChangingTheConfiguredDatabase() {
        ConnectParams params = new ConnectParams(
            "db.example.com",
            20013,
            "appdb",
            "user",
            "password",
            "CLIENT_LOCALE=zh_cn.utf8",
            "",
            false
        );
        params.setGbase_server("gbase01");

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://db.example.com:20013/sysmaster:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8",
            Gbase8sAgent.buildUrlForDatabase(params, "sysmaster")
        );
    }

    @Test
    void replacesDatabaseInCustomConnectionStringForDatabaseListing() {
        ConnectParams params = new ConnectParams(
            "",
            0,
            "",
            "user",
            "password",
            "",
            "jdbc:gbasedbt-sqli://db.example.com:20013/appdb:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8",
            false
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://db.example.com:20013/sysmaster:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_cn.utf8",
            Gbase8sAgent.buildUrlForDatabase(params, "sysmaster")
        );
    }

    @Test
    void overrideLocaleParamsRewritesBothLocalesPreservingOthers() {
        Assertions.assertEquals(
            "GBASEDBTSERVER=gbase01;CLIENT_LOCALE=en_US.819;DB_LOCALE=en_US.819;NEWCODESET=UTF8,utf8,57372",
            Gbase8sAgent.overrideLocaleParams(
                "GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_CN.utf8;DB_LOCALE=zh_CN.utf8;NEWCODESET=UTF8,utf8,57372",
                "en_US.819"
            )
        );
        // Appends both when neither is present.
        Assertions.assertEquals(
            "GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_CN.57372;DB_LOCALE=zh_CN.57372",
            Gbase8sAgent.overrideLocaleParams("GBASEDBTSERVER=gbase01", "zh_CN.57372")
        );
        // Blank collate is a no-op.
        Assertions.assertEquals(
            "DB_LOCALE=zh_CN.utf8",
            Gbase8sAgent.overrideLocaleParams("DB_LOCALE=zh_CN.utf8", "  ")
        );
    }

    @Test
    void overrideLocaleParamsRejectsUnsafeCollate() {
        // A server-reported collation is concatenated into the JDBC URL, so anything outside the
        // ordinary-locale whitelist must be ignored rather than injected.
        Assertions.assertEquals(
            "DB_LOCALE=zh_CN.utf8",
            Gbase8sAgent.overrideLocaleParams("DB_LOCALE=zh_CN.utf8", "en_US.819;NEWCODESET=x")
        );
        Assertions.assertEquals(
            "DB_LOCALE=zh_CN.utf8",
            Gbase8sAgent.overrideLocaleParams("DB_LOCALE=zh_CN.utf8", "bad locale")
        );
        Assertions.assertEquals(
            "DB_LOCALE=zh_CN.utf8",
            Gbase8sAgent.overrideLocaleParams("DB_LOCALE=zh_CN.utf8", "a".repeat(200))
        );
    }

    @Test
    void rewritesLocaleToTargetDatabaseCollateSoCrossLocaleDatabaseOpens() {
        // The reported connection pins DB_LOCALE=zh_CN.utf8 for `dcss`; opening the differently
        // locale `gbase8s` database (real collate en_US.819) must rewrite the locale to en_US.819.
        ConnectParams params = new ConnectParams(
            "192.168.5.65",
            9088,
            "dcss",
            "gbasedbt",
            "secret",
            "GBASEDBTSERVER=gbaseserver;DB_LOCALE=zh_CN.utf8;CLIENT_LOCALE=zh_CN.utf8;NEWCODESET=UTF8,utf8,57372;DELIMIDENT=y",
            "",
            false
        );

        String url = Gbase8sAgent.buildUrl(
            new ConnectParams(
                params.getHost(),
                params.getPort(),
                "gbase8s",
                params.getUsername(),
                params.getPassword(),
                Gbase8sAgent.overrideLocaleParams(params.getUrl_params(), "en_US.819"),
                params.getConnection_string(),
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:gbasedbt-sqli://192.168.5.65:9088/gbase8s:GBASEDBTSERVER=gbaseserver;DB_LOCALE=en_US.819;CLIENT_LOCALE=en_US.819;NEWCODESET=UTF8,utf8,57372;DELIMIDENT=y",
            url
        );
    }

    @Test
    void createDatabaseLocaleDirectiveIsRoutedToLocaleSession() {
        // The directive branch must fire only for a leading DBX_DB_LOCALE directive on a CREATE
        // DATABASE statement; anything else returns null and falls through to the normal query
        // path. Parsing is tested directly because both paths throw identically when unconnected.
        Gbase8sAgent.CreateDatabaseLocaleDirective directive = Gbase8sAgent.parseCreateDatabaseLocaleDirective(
            "-- DBX_DB_LOCALE=zh_CN.utf8\nCREATE DATABASE app_db;"
        );
        Assertions.assertNotNull(directive);
        Assertions.assertEquals("zh_CN.utf8", directive.locale());
        Assertions.assertEquals("CREATE DATABASE app_db;", directive.statement());
        Assertions.assertNull(Gbase8sAgent.parseCreateDatabaseLocaleDirective("CREATE DATABASE app_db;"));
        Assertions.assertNull(Gbase8sAgent.parseCreateDatabaseLocaleDirective(
            "-- DBX_DB_LOCALE=zh_CN.utf8\nDROP DATABASE app_db;"));
        Assertions.assertNull(Gbase8sAgent.parseCreateDatabaseLocaleDirective(null));
    }

    @Test
    void parseDropDatabaseNameRecognizesBareDrop() {
        Assertions.assertEquals("app_db", Gbase8sAgent.parseDropDatabaseName("DROP DATABASE app_db;"));
        Assertions.assertEquals("app_db", Gbase8sAgent.parseDropDatabaseName("  drop database app_db  "));
        Assertions.assertEquals("app_db", Gbase8sAgent.parseDropDatabaseName("Drop Database app_db"));
        Assertions.assertNull(Gbase8sAgent.parseDropDatabaseName("SELECT * FROM t;"));
        Assertions.assertNull(Gbase8sAgent.parseDropDatabaseName("CREATE DATABASE app_db;"));
        Assertions.assertNull(Gbase8sAgent.parseDropDatabaseName("DROP DATABASE \"app db\";"));
        Assertions.assertNull(Gbase8sAgent.parseDropDatabaseName(null));
    }

    @Test
    void omitsOwnerSchemasWhenTheDatabaseCannotUseThemInDml() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(
            agent,
            schemaConnection(false, sql, resultSet(new String[]{"owner"}, new Object[][]{{"gbasedbt"}}))
        );

        Assertions.assertTrue(agent.listSchemas().isEmpty());
        Assertions.assertTrue(sql.isEmpty());
    }

    @Test
    void listsOwnerSchemasWhenTheDatabaseSupportsThemInDml() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(
            agent,
            schemaConnection(true, sql, resultSet(new String[]{"owner"}, new Object[][]{{"gbasedbt"}}))
        );

        Assertions.assertEquals(List.of("gbasedbt"), agent.listSchemas());
        Assertions.assertEquals(2, sql.size());
        Assertions.assertTrue(sql.get(1).contains("p.type = 0"));
    }

    @Test
    void constrainedListTablesUsesGbase8sSystemTableQuery() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"tabname", "tabtype"},
            new Object[][]{
                {"user_order", "T"}
            }
        )));

        List<TableInfo> tables = agent.listTables(
            "app",
            new MetadataListConstraints("user", 1, 1, List.of("TABLE"))
        );

        Assertions.assertEquals(1, tables.size());
        Assertions.assertEquals("user_order", tables.get(0).getName());
        Assertions.assertTrue(sql.get(0).contains("FROM systables"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("SELECT SKIP 1 FIRST 1"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("UPPER(t.tabname) LIKE ?"), sql.get(0));
    }

    @Test
    void listTablesLoadsGbase8sTableComments() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"tabname", "tabtype", "comments"},
            new Object[][]{
                {"products", "T", "Product catalog"}
            }
        )));

        List<TableInfo> tables = agent.listTables("root");

        Assertions.assertEquals("Product catalog", tables.get(0).getComment());
        Assertions.assertTrue(sql.get(0).contains("LEFT JOIN syscomms"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("t.owner = ?"), sql.get(0));
    }

    @Test
    void listObjectsLoadsGbase8sTablesAndViews() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"tabname", "tabtype", "comments"},
            new Object[][]{
                {"users", "T", "User table"},
                {"v_active_users", "V", "Active users view"}
            }
        ), resultSet(new String[]{"colname"}, new Object[][]{}),
            resultSet(new String[]{"procname", "isproc", "owner"}, new Object[][]{})));

        List<ObjectInfo> objects = agent.listObjects("root");

        Assertions.assertEquals(2, objects.size());
        Assertions.assertEquals("users", objects.get(0).getName());
        Assertions.assertEquals("TABLE", objects.get(0).getObject_type());
        Assertions.assertEquals("v_active_users", objects.get(1).getName());
        Assertions.assertEquals("VIEW", objects.get(1).getObject_type());
        Assertions.assertTrue(sql.get(0).contains("FROM systables"));
    }

    @Test
    void listsOwnerRoutinesAndPaginatesOnceAcrossKinds() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"tabname", "tabtype", "comments"}, new Object[][]{{"t", "T", null}}),
            resultSet(new String[]{"colname"}, new Object[][]{{"type"}}),
            resultSet(new String[]{"procname", "isproc", "owner"},
                new Object[][]{{"calc ", "f", "app "}, {"run", "t", "app"}})));

        List<ObjectInfo> objects = agent.listObjects("app", new MetadataListConstraints(null, 2, 1,
            List.of("TABLE", "FUNCTION", "PROCEDURE")));

        Assertions.assertEquals(List.of("calc", "run"), objects.stream().map(ObjectInfo::getName).toList());
        Assertions.assertEquals(List.of("FUNCTION", "PROCEDURE"), objects.stream().map(ObjectInfo::getObject_type).toList());
        Assertions.assertEquals("app", objects.get(0).getSchema());
        Assertions.assertFalse(sql.get(0).contains("SKIP"), sql.get(0));
        Assertions.assertTrue(sql.get(2).contains("FROM sysprocedures") && sql.get(2).contains("p.owner = ?"), sql.get(2));
        Assertions.assertTrue(sql.get(2).contains("p.type = 0"));
        Assertions.assertFalse(sql.get(2).contains("SKIP"));
    }

    @Test
    void routineOnlyRequestsRetainOwnerWhenNoSchemaIsSelected() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"colname"}, new Object[][]{}),
            resultSet(new String[]{"procname", "isproc", "owner"},
                new Object[][]{{"calc", "f", "app"}, {"call", "t", "app"}, {"other", "f", "app"}})));
        List<ObjectInfo> objects = agent.listObjects(null, new MetadataListConstraints("ca", null, null, List.of("FUNCTION")));
        Assertions.assertEquals(1, objects.size());
        Assertions.assertEquals("app", objects.get(0).getSchema());
        Assertions.assertEquals("calc", objects.get(0).getName());
        Assertions.assertEquals(2, sql.size());
        Assertions.assertTrue(sql.get(1).contains("FROM sysprocedures"));
        Assertions.assertTrue(sql.get(1).contains("UPPER(p.procname) LIKE ?"));
        Assertions.assertTrue(sql.get(1).contains("p.isproc = ?"));
        Assertions.assertFalse(sql.get(1).contains("p.type = 0"));
    }

    @Test
    void routinePagesUseCatalogFilteringAndSkipOnlyOnce() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"colname"}, new Object[][]{{"type"}}),
            resultSet(new String[]{"procname", "isproc", "owner"}, new Object[][]{{"calc", "f", "app"}}),
            resultSet(new String[]{"procname", "isproc", "owner"}, new Object[][]{{"run", "t", "app"}})));

        for (String kind : List.of("FUNCTION", "PROCEDURE")) {
            List<ObjectInfo> page = agent.listObjects("app", new MetadataListConstraints(null, 1, 2, List.of(kind)));
            Assertions.assertEquals(1, page.size());
            Assertions.assertEquals(kind, page.get(0).getObject_type());
            String query = sql.get(sql.size() - 1);
            Assertions.assertTrue(query.startsWith("SELECT SKIP 2 FIRST 1 "), query);
            Assertions.assertTrue(query.contains("p.isproc = ?") && query.contains("p.type = 0"), query);
            Assertions.assertTrue(query.contains("GROUP BY p.procname, p.isproc, p.owner"), query);
        }
        Assertions.assertEquals(3, sql.size());
    }

    @Test
    void routineSourceKeepsOverloadsSeparateAndReadOnly() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"colname"}, new Object[][]{{"type"}}),
            resultSet(new String[]{"procid", "data"}, new Object[][]{
                {"101", "create function calc("}, {"101", "n int) end function;"},
                {"102", "create function calc(n float) end function;"}
            })));
        ObjectSource source = agent.getObjectSource("app", "calc", "FUNCTION");
        Assertions.assertEquals("create function calc(n int) end function;\n\ncreate function calc(n float) end function;", source.getSource());
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(sql.get(1).contains("p.owner = ?") && sql.get(1).contains("p.isproc = ?"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("p.type = 0"));
        Assertions.assertTrue(sql.get(1).contains("ORDER BY p.procid, b.seqno"), sql.get(1));
    }

    @Test
    void constrainedListObjectsFiltersGbase8sViews() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"tabname", "tabtype", "comments"},
            new Object[][]{
                {"v_orders", "V", null}
            }
        )));

        List<ObjectInfo> objects = agent.listObjects(
            "gbasedbt",
            new MetadataListConstraints(null, null, null, List.of("VIEW"))
        );

        Assertions.assertEquals(1, objects.size());
        Assertions.assertEquals("v_orders", objects.get(0).getName());
        Assertions.assertEquals("VIEW", objects.get(0).getObject_type());
        Assertions.assertTrue(sql.get(0).contains("FROM systables"));
        Assertions.assertTrue(sql.get(0).contains("tabtype IN ('V')"));
        Assertions.assertTrue(sql.get(0).contains("' VERSION'"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("'gbasedbt'"), sql.get(0));
        Assertions.assertEquals(1, sql.size());
    }

    @Test
    void extractsPrimaryKeyColumnNumbersFromGbase8sIndexParts() {
        Assertions.assertEquals(
            Set.of(1, 3, 5),
            Gbase8sAgent.primaryKeyColumnNumbers(Arrays.asList(1, -3, 0, 5, null))
        );
    }

    @Test
    void getColumnsUsesGbase8sSystemCatalog() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        Connection connection = preparedConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{
                    {1, 0, null, null, null, null, null, null, null, null, null, null, null, null, null, null}
                }
            ),
            resultSet(new String[]{"colname", "column_default", "default_class"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"product_id", 258, 1, 4, "Product identifier"},
                    {"sku", 13, 2, 40, null},
                    {"price", 5, 3, 3074, "Unit price"}
                }
            )
        );
        TestSupport.setPrivateConnection(agent, connection);
        agent.afterConnect(new ConnectParams(
            "", 0, "", "", "", "NOTSQLMODE=mysql;SQLMODE=ansi", "", false
        ), connection);

        List<ColumnInfo> columns = agent.getColumns("root", "products");

        Assertions.assertEquals(4, sql.size());
        Assertions.assertTrue(sql.get(0).contains("FROM sysconstraints"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("t.owner = ?"), sql.get(0));
        Assertions.assertTrue(sql.get(1).contains("JOIN sysdefaults"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("gbasedbt.get_default_value("), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("WHEN 'L' THEN gbasedbt.get_default_value(c.coltype, c.extended_id, c.collength, d.`default`::lvarchar(256))"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("ELSE d.`default`"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("d.class = 'T'"), sql.get(1));
        Assertions.assertFalse(sql.get(1).contains("seqno"), sql.get(1));
        Assertions.assertTrue(sql.get(2).contains("JOIN sysdefaultsexpr"), sql.get(2));
        Assertions.assertTrue(sql.get(2).contains("e.`default` AS column_default"), sql.get(2));
        Assertions.assertTrue(sql.get(3).contains("FROM syscolumns"), sql.get(3));
        Assertions.assertTrue(sql.get(3).contains("t.owner = ?"), sql.get(3));
        Assertions.assertEquals(3, columns.size());
        Assertions.assertEquals("product_id", columns.get(0).getName());
        Assertions.assertEquals("INTEGER", columns.get(0).getData_type());
        Assertions.assertFalse(columns.get(0).getIs_nullable());
        Assertions.assertTrue(columns.get(0).getIs_primary_key());
        Assertions.assertEquals("VARCHAR", columns.get(1).getData_type());
        Assertions.assertEquals(40, columns.get(1).getCharacter_maximum_length());
        Assertions.assertEquals("DECIMAL", columns.get(2).getData_type());
        Assertions.assertEquals(12, columns.get(2).getNumeric_precision());
        Assertions.assertEquals(2, columns.get(2).getNumeric_scale());
        Assertions.assertEquals("Product identifier", columns.get(0).getComment());
        Assertions.assertEquals("Unit price", columns.get(2).getComment());
        Assertions.assertTrue(sql.get(3).contains("LEFT JOIN syscolcomms"), sql.get(3));
    }

    @Test
    void extendedCharacterColumnsPreserveTypeLengthAndNullabilityInDdl() {
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            new ArrayList<>(),
            resultSet(new String[]{"part1"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default", "default_class"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"channel_list", 63, 1, 1024, null},
                    {"name", 63 + 256, 2, 4096, null},
                    {"national_text", 64, 3, 64, null},
                    {"required_text", 64 + 256, 4, 128, null}
                }
            )
        ));

        List<ColumnInfo> columns = agent.getColumns("root", "activity");
        Assertions.assertEquals(List.of("VARCHAR2", "VARCHAR2", "NVARCHAR2", "NVARCHAR2"),
            columns.stream().map(ColumnInfo::getData_type).toList());
        Assertions.assertEquals(List.of(1024, 4096, 64, 128),
            columns.stream().map(ColumnInfo::getCharacter_maximum_length).toList());
        Assertions.assertEquals(List.of(true, false, true, false),
            columns.stream().map(ColumnInfo::getIs_nullable).toList());
        String ddl = DdlBuilder.buildTableDdl("root", "activity", columns, List.of(), List.of());
        Assertions.assertEquals("""
            CREATE TABLE "root"."activity" (
              "channel_list" VARCHAR2(1024),
              "name" VARCHAR2(4096) NOT NULL,
              "national_text" NVARCHAR2(64),
              "required_text" NVARCHAR2(128) NOT NULL
            );
            """, ddl);
    }

    @Test
    void mapsExtendedDataTypesFromCatalogAndFallbacks() {
        // Extended types resolved from sysxtdtypes.name
        Assertions.assertEquals("BLOB", Gbase8sAgent.mapColType(41, 72, "blob"));
        Assertions.assertEquals("CLOB", Gbase8sAgent.mapColType(41, 72, "clob"));
        Assertions.assertEquals("BOOLEAN", Gbase8sAgent.mapColType(41, 1, "boolean"));
        Assertions.assertEquals("LVARCHAR", Gbase8sAgent.mapColType(40, 255, "lvarchar"));
        Assertions.assertEquals("JSON", Gbase8sAgent.mapColType(41, 0, "json"));
        Assertions.assertEquals("BSON", Gbase8sAgent.mapColType(41, 0, "bson"));
        Assertions.assertEquals("USER_DEFINED", Gbase8sAgent.mapColType(41, 16, "user_defined"));

        // Fallback when extended_name is empty or null: length 72 is smart LOB (BLOB), length 1 is BOOLEAN
        Assertions.assertEquals("BLOB", Gbase8sAgent.mapColType(41, 72, null));
        Assertions.assertEquals("BOOLEAN", Gbase8sAgent.mapColType(41, 1, null));
        Assertions.assertEquals("BOOLEAN", Gbase8sAgent.mapColType(41, 0, ""));
        Assertions.assertEquals("BOOLEAN", Gbase8sAgent.mapColType(41));
    }

    @Test
    void getColumnsResolvesExtendedTypesSuchAsBlobClobAndBoolean() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            resultSet(new String[]{"part1"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default", "default_class"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments", "extended_name"},
                new Object[][]{
                    {"photo", 41, 1, 72, "Profile image", "blob"},
                    {"document", 41, 2, 72, null, "clob"},
                    {"is_active", 41 + 256, 3, 1, null, "boolean"},
                    {"notes", 40, 4, 2000, null, "lvarchar"},
                    {"meta", 41, 5, 0, null, "json"}
                }
            )
        ));

        List<ColumnInfo> columns = agent.getColumns("root", "media");

        Assertions.assertTrue(sql.get(3).contains("LEFT JOIN sysxtdtypes x ON x.extended_id = c.extended_id"), sql.get(3));
        Assertions.assertEquals(5, columns.size());

        // BLOB and CLOB must NOT be misidentified as BOOLEAN
        Assertions.assertEquals("BLOB", columns.get(0).getData_type());
        Assertions.assertNull(columns.get(0).getCharacter_maximum_length());
        Assertions.assertTrue(columns.get(0).getIs_nullable());
        Assertions.assertEquals("Profile image", columns.get(0).getComment());

        Assertions.assertEquals("CLOB", columns.get(1).getData_type());
        Assertions.assertNull(columns.get(1).getCharacter_maximum_length());
        Assertions.assertTrue(columns.get(1).getIs_nullable());

        Assertions.assertEquals("BOOLEAN", columns.get(2).getData_type());
        Assertions.assertFalse(columns.get(2).getIs_nullable());

        Assertions.assertEquals("LVARCHAR", columns.get(3).getData_type());
        Assertions.assertEquals(2000, columns.get(3).getCharacter_maximum_length());

        Assertions.assertEquals("JSON", columns.get(4).getData_type());

        String ddl = DdlBuilder.buildTableDdl("root", "media", columns, List.of(), List.of());
        Assertions.assertEquals("""
            CREATE TABLE "root"."media" (
              "photo" BLOB,
              "document" CLOB,
              "is_active" BOOLEAN NOT NULL,
              "notes" LVARCHAR(2000),
              "meta" JSON
            );
            """, ddl);
    }

    @Test
    void getColumnsFallsBackWhenSysxtdtypesQueryFailsAndInfersBlobByLength() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, fallbackOnSysxtdtypesFailureConnection(
            sql,
            resultSet(new String[]{"part1"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default", "default_class"}, new Object[][]{}),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            // When query with sysxtdtypes fails, fallback query without sysxtdtypes succeeds
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"blob_col", 41, 1, 72, null},
                    {"bool_col", 41, 2, 1, null}
                }
            )
        ));

        List<ColumnInfo> columns = agent.getColumns("root", "mixed");

        Assertions.assertEquals(2, columns.size());
        Assertions.assertEquals("BLOB", columns.get(0).getData_type());
        Assertions.assertEquals("BOOLEAN", columns.get(1).getData_type());
    }

    @Test
    void getColumnsLoadsDefaultsFromDefaultExpressionCatalogInMysqlCompatMode() throws Exception {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        Connection connection = preparedConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{{1, 0, null, null, null, null, null, null, null, null, null, null, null, null, null, null}}
            ),
            resultSet(new String[]{"colname", "column_default", "default_class"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "column_default"},
                new Object[][]{{"op_id", "'0'"}, {"created_at", "current_timestamp"}}
            ),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"id", 258, 1, 4, null},
                    {"op_id", 2, 2, 4, null},
                    {"created_at", 10, 3, 8, null}
                }
            )
        );
        TestSupport.setPrivateConnection(agent, connection);
        agent.afterConnect(new ConnectParams(
            "",
            0,
            "",
            "",
            "",
            "GBASEDBTSERVER=gbase01;SQLMODE=mysql;CLIENT_LOCALE=zh_CN.57372;DB_LOCALE=zh_CN.57372;ifx_lock_mode_wait=60;",
            "",
            false
        ), connection);

        List<ColumnInfo> columns = agent.getColumns("root", "system_user");

        Assertions.assertEquals(4, sql.size());
        Assertions.assertTrue(sql.get(1).contains("JOIN sysdefaults"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("gbasedbt.get_default_value("), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("d.`default`::lvarchar(256)"), sql.get(1));
        Assertions.assertTrue(sql.get(2).contains("JOIN sysdefaultsexpr"), sql.get(2));
        Assertions.assertTrue(sql.get(2).contains("e.type = 'T'"), sql.get(2));
        Assertions.assertTrue(sql.get(2).contains("e.`default` AS column_default"), sql.get(2));
        Assertions.assertTrue(sql.get(2).contains("t.owner = ?"), sql.get(2));
        Assertions.assertNull(columns.get(0).getColumn_default());
        Assertions.assertEquals("'0'", columns.get(1).getColumn_default());
        Assertions.assertEquals("current_timestamp", columns.get(2).getColumn_default());
    }

    @Test
    void getColumnsLoadsDefaultsFromSysdefaultsTypeMarkers() throws Exception {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        Connection connection = preparedConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{}
            ),
            // Rows shaped like the decoding query: type='L' rows carry the
            // gbasedbt.get_default_value() result — decoded ("0", unencoded)
            // for the INTEGER column and unquoted for the VARCHAR column.
            resultSet(
                new String[]{"colname", "coltype", "column_default", "default_class"},
                new Object[][]{
                    {"status", 13, "active", "L"},
                    {"quantity", 2, "0", "L"},
                    {"created_by", 13, null, "U"},
                    {"created_at", 10, null, "C"}
                }
            ),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"id", 258, 1, 4, null},
                    {"status", 13, 2, 20, null},
                    {"quantity", 2, 3, 4, null},
                    {"created_by", 13, 4, 32, null},
                    {"created_at", 10, 5, 8, null}
                }
            )
        );
        TestSupport.setPrivateConnection(agent, connection);
        agent.afterConnect(new ConnectParams("localhost", 9088, "appdb", "", "", "GBASEDBTSERVER=gbase8s;", "", false), connection);

        List<ColumnInfo> columns = agent.getColumns("root", "orders");

        Assertions.assertEquals(4, sql.size());
        Assertions.assertTrue(sql.get(1).contains("JOIN sysdefaults"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("gbasedbt.get_default_value("), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("WHEN 'L' THEN gbasedbt.get_default_value(c.coltype, c.extended_id, c.collength, d.`default`::lvarchar(256))"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("d.class = 'T'"), sql.get(1));
        Assertions.assertFalse(sql.get(1).contains("seqno"), sql.get(1));
        Assertions.assertNull(columns.get(0).getColumn_default());
        // Character literals come back unquoted from the builtin, so quotes are re-added.
        Assertions.assertEquals("'active'", columns.get(1).getColumn_default());
        // Non-character literals are decoded without any 6-bit prefix or quotes.
        Assertions.assertEquals("0", columns.get(2).getColumn_default());
        Assertions.assertEquals("USER", columns.get(3).getColumn_default());
        Assertions.assertEquals("CURRENT", columns.get(4).getColumn_default());
    }

    @Test
    void sysdefaultsValuesWinOverExpressionCatalogEntriesForTheSameColumn() throws Exception {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        Connection connection = preparedConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{}
            ),
            resultSet(
                new String[]{"colname", "coltype", "column_default", "default_class"},
                new Object[][]{{"level", 2, "1", "L"}}
            ),
            resultSet(
                new String[]{"colname", "column_default"},
                new Object[][]{{"level", "level_seq.nextval"}, {"extra", "expr"}}
            ),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"id", 258, 1, 4, null},
                    {"level", 2, 2, 4, null}
                }
            )
        );
        TestSupport.setPrivateConnection(agent, connection);
        agent.afterConnect(new ConnectParams("localhost", 9088, "appdb", "", "", "GBASEDBTSERVER=gbase8s;", "", false), connection);

        List<ColumnInfo> columns = agent.getColumns("root", "levels");

        // The canonical sysdefaults value is kept; the expression row for the
        // same column is ignored, while a column only the expression catalog
        // knows still contributes.
        Assertions.assertEquals("1", columns.get(1).getColumn_default());
    }

    @Test
    void defaultClassKeywordMapsInformixDefaultClauseKeywords() {
        Assertions.assertEquals("USER", Gbase8sAgent.defaultClassKeyword("U"));
        Assertions.assertEquals("CURRENT", Gbase8sAgent.defaultClassKeyword("C"));
        Assertions.assertEquals("TODAY", Gbase8sAgent.defaultClassKeyword("T"));
        Assertions.assertEquals("DBSERVERNAME", Gbase8sAgent.defaultClassKeyword("S"));
        Assertions.assertEquals("NULL", Gbase8sAgent.defaultClassKeyword("N"));
        Assertions.assertNull(Gbase8sAgent.defaultClassKeyword("L"));
        Assertions.assertNull(Gbase8sAgent.defaultClassKeyword(null));
    }

    @Test
    void sanitizeColumnDefaultStripsTrailingNulBytesAndEmptyExpressions() {
        Assertions.assertEquals("'2'", Gbase8sAgent.sanitizeColumnDefault("'2'\0\0\0"));
        Assertions.assertEquals("''", Gbase8sAgent.sanitizeColumnDefault("''\0\0\0"));
        Assertions.assertEquals("'0'", Gbase8sAgent.sanitizeColumnDefault("'0' \0\0"));
        Assertions.assertEquals("current_timestamp", Gbase8sAgent.sanitizeColumnDefault("current_timestamp\0"));
        Assertions.assertNull(Gbase8sAgent.sanitizeColumnDefault("\0\0\0"));
        Assertions.assertNull(Gbase8sAgent.sanitizeColumnDefault("   \0  "));
        Assertions.assertNull(Gbase8sAgent.sanitizeColumnDefault(null));
        Assertions.assertNull(Gbase8sAgent.sanitizeColumnDefault(""));
    }

    @Test
    void getColumnsAndDdlStripTrailingNulBytesFromDefaults() throws Exception {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        Connection connection = preparedConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{{1, 0, null, null, null, null, null, null, null, null, null, null, null, null, null, null}}
            ),
            // Rows shaped like the decoding query: decoded literals per column
            // type, possibly with stray NUL padding from the catalog column.
            resultSet(
                new String[]{"colname", "coltype", "column_default", "default_class"},
                new Object[][]{
                    {"show_status", 257, "2", "L"},
                    {"name", 13, "", "L"},
                    {"banner", 256, "hi\0\0", "L"},
                    {"empty_default", 258, null, "L"}
                }
            ),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"id", 258, 1, 4, null},
                    {"show_status", 257, 2, 2, null},
                    {"name", 13, 3, 765, null},
                    {"banner", 256, 4, 8, null},
                    {"empty_default", 258, 5, 4, null}
                }
            )
        );
        TestSupport.setPrivateConnection(agent, connection);
        agent.afterConnect(new ConnectParams(
            "localhost", 9088, "appdb", "", "", "GBASEDBTSERVER=gbase8s;", "", false
        ), connection);

        List<ColumnInfo> columns = agent.getColumns("root", "test_table");
        Assertions.assertEquals(5, columns.size());
        Assertions.assertNull(columns.get(0).getColumn_default());
        // Non-character literals decode to plain unquoted SQL.
        Assertions.assertEquals("2", columns.get(1).getColumn_default());
        // An empty character literal keeps its quotes.
        Assertions.assertEquals("''", columns.get(2).getColumn_default());
        // NUL padding is cut before the character literal is re-quoted.
        Assertions.assertEquals("'hi'", columns.get(3).getColumn_default());
        Assertions.assertNull(columns.get(4).getColumn_default());

        String ddl = DdlBuilder.buildTableDdl("root", "test_table", columns, List.of(), List.of());
        Assertions.assertFalse(ddl.contains("\0"), "DDL must not contain NUL bytes");
        Assertions.assertTrue(ddl.contains("\"show_status\" SMALLINT NOT NULL DEFAULT 2"));
        Assertions.assertTrue(ddl.contains("\"name\" VARCHAR(765) DEFAULT ''"));
        Assertions.assertTrue(ddl.contains("\"banner\" CHAR(8) NOT NULL DEFAULT 'hi'"));
        Assertions.assertTrue(ddl.contains("\"empty_default\" INTEGER NOT NULL"));
        Assertions.assertFalse(ddl.contains("\"empty_default\" INTEGER NOT NULL DEFAULT"));
    }

    @Test
    void defaultsQueriesBacktickTheReservedDefaultColumnInEverySqlMode() {
        // The GBase JDBC driver rejects a bare `default` column reference with a
        // syntax error regardless of SQLMODE, so both defaults catalogs are
        // always queried through the backtick-quoted form (verified against a
        // real GBase 8s 8.8 server with driver 3.6.5.21 in standard mode and
        // SQLMODE=mysql).
        String[][] configs = {
            {"SQLMODE=ansi", "jdbc:gbasedbt-sqli://localhost:9088/appdb:GBASEDBTSERVER=gbase8s;SQLMODE=mysql"},
            {"SQLMODE=mysql", "jdbc:gbasedbt-sqli://localhost:9088/appdb:GBASEDBTSERVER=gbase8s;SQLMODE=ansi"},
            {"SQLMODE=mysql", "jdbc:gbasedbt-sqli://localhost:9088/appdb:GBASEDBTSERVER=gbase8s"}
        };
        for (String[] config : configs) {
            List<String> sql = new ArrayList<>();
            Gbase8sAgent agent = new Gbase8sAgent();
            Connection connection = preparedConnection(
                sql,
                resultSet(
                    new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                    new Object[][]{}
                ),
                resultSet(new String[]{"colname", "coltype", "column_default", "default_class"}, new Object[][]{}),
                resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
                resultSet(new String[]{"colname", "coltype", "colno", "collength", "comments"}, new Object[][]{})
            );
            TestSupport.setPrivateConnection(agent, connection);
            agent.afterConnect(new ConnectParams(
                "localhost", 9088, "appdb", "", "", config[0], config[1], false
            ), connection);

            agent.getColumns("root", "system_user");

            Assertions.assertTrue(sql.get(1).contains("d.`default`::lvarchar(256)"), sql.get(1));
            Assertions.assertFalse(sql.get(1).contains("ELSE d.default "), sql.get(1));
            Assertions.assertTrue(sql.get(2).contains("e.`default` AS column_default"), sql.get(2));
        }
    }

    @Test
    void getColumnsFallsBackWhenDefaultCatalogQueryFails() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, defaultQueryFailureConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{{1, 0, null, null, null, null, null, null, null, null, null, null, null, null, null, null}}
            ),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{{"id", 258, 1, 4, null}, {"name", 13, 2, 64, null}}
            )
        ));

        List<ColumnInfo> columns = agent.getColumns("root", "system_user");

        // Both default catalogs fail; the columns query still runs and columns
        // come back without defaults.
        Assertions.assertEquals(4, sql.size());
        Assertions.assertTrue(sql.get(1).contains("JOIN sysdefaults"), sql.get(1));
        Assertions.assertTrue(sql.get(2).contains("JOIN sysdefaultsexpr"), sql.get(2));
        Assertions.assertEquals(2, columns.size());
        Assertions.assertNull(columns.get(0).getColumn_default());
        Assertions.assertNull(columns.get(1).getColumn_default());
    }

    @Test
    void getColumnsFallsBackToRawSysdefaultsWhenDecodeRoutineIsMissing() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, decodeRoutineMissingConnection(
            sql,
            resultSet(
                new String[]{"part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{}
            ),
            // Rows shaped like the plain undecoded query: raw `default` text,
            // where character literals are unquoted and non-character ones
            // carry the 6-bit prefix documented by IBM SYSDEFAULTS.
            resultSet(
                new String[]{"colname", "coltype", "column_default", "default_class"},
                new Object[][]{
                    {"status", 13, "active", "L"},
                    {"quantity", 2, "xn9g 0", "L"},
                    {"created_by", 13, null, "U"}
                }
            ),
            resultSet(new String[]{"colname", "column_default"}, new Object[][]{}),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments"},
                new Object[][]{
                    {"status", 13, 1, 20, null},
                    {"quantity", 2, 2, 4, null},
                    {"created_by", 13, 3, 32, null}
                }
            )
        ));

        List<ColumnInfo> columns = agent.getColumns("root", "orders");

        // The decoding query fails on the missing builtin, the plain sysdefaults
        // query runs in its place, and defaults are still populated (character
        // literals still re-quoted by column type).
        Assertions.assertEquals(5, sql.size());
        Assertions.assertTrue(sql.get(1).contains("gbasedbt.get_default_value("), sql.get(1));
        Assertions.assertFalse(sql.get(2).contains("get_default_value"), sql.get(2));
        Assertions.assertTrue(sql.get(2).contains("d.`default` AS column_default"), sql.get(2));
        Assertions.assertTrue(sql.get(3).contains("JOIN sysdefaultsexpr"), sql.get(3));
        Assertions.assertEquals("'active'", columns.get(0).getColumn_default());
        Assertions.assertEquals("xn9g 0", columns.get(1).getColumn_default());
        Assertions.assertEquals("USER", columns.get(2).getColumn_default());
    }

    @Test
    void charFamilyColTypesCoverInformixCharacterTypesOnly() {
        // CHAR, VARCHAR, NCHAR, NVARCHAR, LVARCHAR — with and without the
        // nullable-flag bits above the base type.
        Assertions.assertTrue(Gbase8sAgent.isCharFamilyColType(0));
        Assertions.assertTrue(Gbase8sAgent.isCharFamilyColType(13));
        Assertions.assertTrue(Gbase8sAgent.isCharFamilyColType(15));
        Assertions.assertTrue(Gbase8sAgent.isCharFamilyColType(16));
        Assertions.assertTrue(Gbase8sAgent.isCharFamilyColType(40));
        Assertions.assertTrue(Gbase8sAgent.isCharFamilyColType(13 + 256));
        // Numeric, date/time and extended (BOOLEAN/BLOB) literals stay unquoted.
        Assertions.assertFalse(Gbase8sAgent.isCharFamilyColType(1));
        Assertions.assertFalse(Gbase8sAgent.isCharFamilyColType(2));
        Assertions.assertFalse(Gbase8sAgent.isCharFamilyColType(5));
        Assertions.assertFalse(Gbase8sAgent.isCharFamilyColType(7));
        Assertions.assertFalse(Gbase8sAgent.isCharFamilyColType(10));
        Assertions.assertFalse(Gbase8sAgent.isCharFamilyColType(41));
    }

    @Test
    void quoteCharacterDefaultWrapsAndDoublesQuotes() {
        Assertions.assertEquals("'active'", Gbase8sAgent.quoteCharacterDefault("active"));
        // An empty character literal still gets its quotes.
        Assertions.assertEquals("''", Gbase8sAgent.quoteCharacterDefault(""));
        Assertions.assertEquals("''", Gbase8sAgent.quoteCharacterDefault(null));
        // Embedded quotes are doubled, NUL padding is cut, inner blanks kept.
        Assertions.assertEquals("'it''s'", Gbase8sAgent.quoteCharacterDefault("it's"));
        Assertions.assertEquals("'hi'", Gbase8sAgent.quoteCharacterDefault("hi\0\0"));
        Assertions.assertEquals("' padded '", Gbase8sAgent.quoteCharacterDefault(" padded "));
    }

    @Test
    void listIndexesLoadsGbase8sSystemCatalogIndexes() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            resultSet(
                new String[]{"colno", "colname"},
                new Object[][]{
                    {1, "product_id"},
                    {2, "sku"},
                    {3, "created_at"}
                }
            ),
            resultSet(
                new String[]{"idxname", "idxtype", "constrtype", "part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8", "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"},
                new Object[][]{
                    {"products_pk", "U", "P", 1, 0, null, null, null, null, null, null, null, null, null, null, null, null, null, null},
                    {"products_sku_created", "D", null, 2, -3, 0, null, null, null, null, null, null, null, null, null, null, null, null, null}
                }
            )
        ));

        List<IndexInfo> indexes = agent.listIndexes("root", "products");

        Assertions.assertEquals(2, indexes.size());
        Assertions.assertEquals(List.of("product_id"), indexes.get(0).getColumns());
        Assertions.assertTrue(indexes.get(0).getIs_unique());
        Assertions.assertTrue(indexes.get(0).getIs_primary());
        Assertions.assertEquals(List.of("sku", "created_at"), indexes.get(1).getColumns());
        Assertions.assertFalse(indexes.get(1).getIs_unique());
        Assertions.assertFalse(indexes.get(1).getIs_primary());
        Assertions.assertTrue(sql.get(0).contains("FROM syscolumns"), sql.get(0));
        Assertions.assertTrue(sql.get(1).contains("FROM sysindexes"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("LEFT JOIN sysconstraints"), sql.get(1));
    }

    @Test
    void resolvesGbase8sIndexPartsInDeclaredOrder() {
        Assertions.assertEquals(
            List.of("sku", "created_at"),
            Gbase8sAgent.resolveIndexColumns(List.of(2, -3, 0), Map.of(2, "sku", 3, "created_at"))
        );
    }

    @Test
    void getObjectSourceUsesGbase8sViewCatalog() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            resultSet(
                new String[]{"viewtext"},
                new Object[][]{
                    {"create view \"gbasedbt\".demo_view as select "},
                    {"* from products;   "}
                }
            ),
            resultSet(
                new String[]{"tabid", "owner", "system_boundary_tabid"},
                new Object[][]{
                    {1000, "gbasedbt", 614}
                }
            )
        ));

        ObjectSource source = agent.getObjectSource("gbasedbt", "demo_view", "VIEW");

        Assertions.assertEquals("demo_view", source.getName());
        Assertions.assertEquals("VIEW", source.getObject_type());
        Assertions.assertEquals("gbasedbt", source.getSchema());
        Assertions.assertEquals("create view \"gbasedbt\".demo_view as select * from products;", source.getSource());
        Assertions.assertTrue(source.isEditable());
        Assertions.assertEquals(2, sql.size());
        Assertions.assertTrue(sql.get(0).contains("FROM sysviews"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("t.owner = ?"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("ORDER BY v.seqno"), sql.get(0));
        Assertions.assertTrue(sql.get(1).contains("system_boundary_tabid"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("SELECT MAX(v.tabid)"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("v.tabname = ' VERSION'"), sql.get(1));
        Assertions.assertTrue(sql.get(1).contains("LOWER(TRIM(v.owner)) = 'gbasedbt'"), sql.get(1));
    }

    @Test
    void getObjectSourceMarksGbase8sSystemViewsReadOnly() {
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            new ArrayList<>(),
            resultSet(
                new String[]{"viewtext"},
                new Object[][]{
                    {"create view \"gbasedbt\".dba_db_links as select * from user_db_links;"}
                }
            ),
            resultSet(
                new String[]{"tabid", "owner", "system_boundary_tabid"},
                new Object[][]{
                    {614, "gbasedbt", 614}
                }
            )
        ));

        ObjectSource source = agent.getObjectSource("gbasedbt", "dba_db_links", "VIEW");

        Assertions.assertFalse(source.isEditable());
    }

    @Test
    void getTableDdlReturnsViewSourceForGbase8sViews() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            resultSet(
                new String[]{"tabtype"},
                new Object[][]{
                    {"V"}
                }
            ),
            resultSet(
                new String[]{"viewtext"},
                new Object[][]{
                    {"create view demo_view as select 1 as id;   "}
                }
            )
        ));

        String ddl = agent.getTableDdl("gbasedbt", "demo_view");

        Assertions.assertEquals("create view demo_view as select 1 as id;", ddl);
        Assertions.assertEquals(2, sql.size());
        Assertions.assertTrue(sql.get(0).contains("SELECT tabtype FROM systables"), sql.get(0));
        Assertions.assertTrue(sql.get(1).contains("FROM sysviews"), sql.get(1));
    }

    @Test
    void getTableDdlStripsNulBytesFromSysviewsChunks() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            resultSet(
                new String[]{"tabtype"},
                new Object[][]{
                    {"V"}
                }
            ),
            resultSet(
                new String[]{"viewtext"},
                new Object[][]{
                    {"create view v1 as select 1 as id; \0\0\0"},
                    {"\0\0\0"}
                }
            )
        ));

        String ddl = agent.getTableDdl("gbasedbt", "v1");

        Assertions.assertEquals("create view v1 as select 1 as id;", ddl);
        Assertions.assertFalse(ddl.contains("\0"));
    }

    @Test
    void getTableDdlEmitsTableAndColumnCommentsFromSyscommsAndSyscolcomms() {
        List<String> sql = new ArrayList<>();
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            // 1. tableType(schema, table)
            resultSet(new String[]{"tabtype"}, new Object[][]{{"T"}}),
            // 2. listIndexes: loadColumnNamesByNumber + sysindexes
            resultSet(new String[]{"colno", "colname"}, new Object[][]{{1, "id"}, {2, "title"}}),
            resultSet(new String[0], new Object[0][]),
            // 3. listTables (via getTableComment)
            resultSet(
                new String[]{"tabname", "tabtype", "comments"},
                new Object[][]{{"orders", "T", "table's 订单表\0"}}
            ),
            // 4. getColumns: primaryKeyColumnNumbers, sysdefaults, sysdefaultsexpr, syscolumns+syscolcomms
            resultSet(
                new String[]{
                    "part1", "part2", "part3", "part4", "part5", "part6", "part7", "part8",
                    "part9", "part10", "part11", "part12", "part13", "part14", "part15", "part16"
                },
                new Object[][]{{1, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null}}
            ),
            resultSet(new String[]{"colname", "coltype", "column_default", "default_class"}, new Object[0][]),
            resultSet(new String[]{"colname", "column_default"}, new Object[0][]),
            resultSet(
                new String[]{"colname", "coltype", "colno", "collength", "comments", "extended_name"},
                new Object[][]{
                    {"id", 258, 1, 4, "owner's 主键\0", null},
                    {"title", 13, 2, 64, "标题说明", null},
                    {"note", 13, 3, 32, "   ", null}
                }
            )
        ));

        String ddl = agent.getTableDdl("gbasedbt", "orders");

        Assertions.assertEquals(
            "CREATE TABLE \"gbasedbt\".\"orders\" (\n"
                + "  \"id\" INTEGER NOT NULL,\n"
                + "  \"title\" VARCHAR(64),\n"
                + "  \"note\" VARCHAR(32),\n"
                + "  PRIMARY KEY (\"id\")\n"
                + ");\n"
                + "\nCOMMENT ON TABLE \"gbasedbt\".\"orders\" IS 'table''s 订单表';"
                + "\nCOMMENT ON COLUMN \"gbasedbt\".\"orders\".\"id\" IS 'owner''s 主键';"
                + "\nCOMMENT ON COLUMN \"gbasedbt\".\"orders\".\"title\" IS '标题说明';",
            ddl
        );
        Assertions.assertFalse(ddl.contains("\0"), ddl);
    }

    @Test
    void executeQueryInvalidatesTableCacheOnCommentStatements() {
        List<String> sql = new ArrayList<>();
        int[] listCalls = {0};
        ResultSet firstTables = resultSet(
            new String[]{"tabname", "tabtype", "comments"},
            new Object[][]{{"orders", "T", "old comment"}}
        );
        ResultSet secondTables = resultSet(
            new String[]{"tabname", "tabtype", "comments"},
            new Object[][]{{"orders", "T", "new comment"}}
        );
        Statement ddlStatement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return false;
            }
            if ("getUpdateCount".equals(method.getName())) {
                return 0;
            }
            return defaultValue(method.getReturnType());
        });
        Gbase8sAgent agent = new Gbase8sAgent();
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if ("getCatalog".equals(method.getName())) {
                return "appdb";
            }
            if ("createStatement".equals(method.getName())) {
                return ddlStatement;
            }
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return proxy(PreparedStatement.class, (stmtMethod, stmtArgs) -> {
                    if ("executeQuery".equals(stmtMethod.getName())) {
                        return listCalls[0]++ == 0 ? firstTables : secondTables;
                    }
                    return defaultValue(stmtMethod.getReturnType());
                });
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        }));

        Assertions.assertEquals("old comment", agent.listTables("gbasedbt").get(0).getComment());
        agent.executeQuery("COMMENT ON TABLE orders IS 'new comment'", null);
        Assertions.assertEquals("new comment", agent.listTables("gbasedbt").get(0).getComment());
        Assertions.assertEquals(2, listCalls[0]);
    }

    private static Connection preparedConnection(List<String> sql, ResultSet... resultSets) {
        int[] resultIndex = {0};
        PreparedStatement statement = proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                int index = Math.min(resultIndex[0], resultSets.length - 1);
                resultIndex[0] += 1;
                return resultSets[index];
            }
            if ("setString".equals(method.getName()) || "close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("getCatalog".equals(method.getName())) {
                return "appdb";
            }
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection defaultQueryFailureConnection(List<String> sql, ResultSet... resultSets) {
        int[] resultIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("getCatalog".equals(method.getName())) {
                return "appdb";
            }
            if ("prepareStatement".equals(method.getName())) {
                String query = String.valueOf(args[0]);
                sql.add(query);
                return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    if ("executeQuery".equals(statementMethod.getName())) {
                        if (query.contains("sysdefault")) {
                            throw new SQLException("Backtick identifiers are not supported");
                        }
                        return resultSets[resultIndex[0]++];
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection decodeRoutineMissingConnection(List<String> sql, ResultSet... resultSets) {
        int[] resultIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("getCatalog".equals(method.getName())) {
                return "appdb";
            }
            if ("prepareStatement".equals(method.getName())) {
                String query = String.valueOf(args[0]);
                sql.add(query);
                return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    if ("executeQuery".equals(statementMethod.getName())) {
                        if (query.contains("get_default_value")) {
                            throw new SQLException("Routine (get_default_value) cannot be resolved.");
                        }
                        return resultSets[resultIndex[0]++];
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection fallbackOnSysxtdtypesFailureConnection(List<String> sql, ResultSet... resultSets) {
        int[] resultIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("getCatalog".equals(method.getName())) {
                return "appdb";
            }
            if ("prepareStatement".equals(method.getName())) {
                String query = String.valueOf(args[0]);
                sql.add(query);
                return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    if ("executeQuery".equals(statementMethod.getName())) {
                        if (query.contains("sysxtdtypes")) {
                            throw new SQLException("sysxtdtypes table query failed");
                        }
                        return resultSets[resultIndex[0]++];
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection schemaConnection(boolean supportsSchemasInDml, List<String> sql, ResultSet resultSet) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            if ("supportsSchemasInDataManipulation".equals(method.getName())) {
                return supportsSchemasInDml;
            }
            return defaultValue(method.getReturnType());
        });
        PreparedStatement statement = proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                if (sql.get(sql.size() - 1).contains("c.colname = 'type'")) {
                    return resultSet(new String[]{"colname"}, new Object[][]{{"type"}});
                }
                return resultSet;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("getCatalog".equals(method.getName())) {
                return "appdb";
            }
            if ("getMetaData".equals(method.getName())) {
                return metadata;
            }
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet resultSet(String[] columns, Object[][] rows) {
        int[] index = {-1};
        Object[] lastValue = {null};
        return proxy(ResultSet.class, (method, args) -> {
            switch (method.getName()) {
                case "next":
                    index[0] += 1;
                    return index[0] < rows.length;
                case "getString":
                    Object value = columnValue(columns, rows[index[0]], args[0]);
                    lastValue[0] = value;
                    return value == null ? null : String.valueOf(value);
                case "getInt":
                    Object intValue = columnValue(columns, rows[index[0]], args[0]);
                    lastValue[0] = intValue;
                    if (intValue == null) {
                        return 0;
                    }
                    if (intValue instanceof Number) {
                        return ((Number) intValue).intValue();
                    }
                    return Integer.parseInt(String.valueOf(intValue));
                case "wasNull":
                    return lastValue[0] == null;
                case "close":
                    return null;
                default:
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

    private static <T> T proxy(Class<T> type, MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                return handler.handle(method, args == null ? new Object[0] : args);
            }
        };
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler));
    }

    private static Object defaultValue(Class<?> type) {
        if (type == Boolean.TYPE) return false;
        if (type == Byte.TYPE) return (byte) 0;
        if (type == Short.TYPE) return (short) 0;
        if (type == Integer.TYPE) return 0;
        if (type == Long.TYPE) return 0L;
        if (type == Float.TYPE) return 0f;
        if (type == Double.TYPE) return 0d;
        if (type == Character.TYPE) return (char) 0;
        return null;
    }

    private interface MethodHandler {
        Object handle(Method method, Object[] args) throws Throwable;
    }
}

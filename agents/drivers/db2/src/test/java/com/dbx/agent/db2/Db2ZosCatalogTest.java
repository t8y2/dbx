package com.dbx.agent.db2;

import com.dbx.agent.ColumnInfo;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.ForeignKeyInfo;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.TableInfo;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The z/OS catalogue surface differs from LUW in ways that only a live
 * subsystem reveals: SYSSCHEMATA does not exist there, DEFAULT is a one-letter
 * source code rather than the value, and CURRENT_SERVER must be spelled with a
 * space. These tests pin the SQL each branch selects so a future edit cannot
 * silently send the LUW statement to z/OS again.
 */
class Db2ZosCatalogTest {

    @Test
    void zosSchemaListingUsesBaseCatalogUnionInsteadOfMissingSysschemata() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        AtomicReference<String> executedSql = new AtomicReference<>();
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, statementConnection(executedSql, captured, rows(
            value("SCHEMA_A"), value("APP"))));

        List<String> schemas = agent.listSchemas();

        assertEquals(Arrays.asList("SCHEMA_A", "APP"), schemas);
        String sql = executedSql.get();
        assertFalse(sql.contains("SYSIBM.SYSSCHEMATA"), "SYSSCHEMATA does not exist on z/OS");
        assertTrue(sql.contains("SYSIBM.SYSTABLES"));
        assertTrue(sql.contains("SYSIBM.SYSVIEWS"));
        assertTrue(sql.contains("SYSIBM.SYSROUTINES"));
        // z/OS rejects "SELECT S FROM (...) T", so the union must stay unwrapped.
        assertFalse(sql.contains(") T"), "z/OS cannot reference a derived-table alias");
    }

    @Test
    void zosDatabasesUsesSpacedSpecialRegister() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        AtomicReference<String> executedSql = new AtomicReference<>();
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, statementConnection(executedSql, captured, rows(value("LOCATION"))));

        agent.listDatabases();

        assertEquals("SELECT CURRENT SERVER FROM SYSIBM.SYSDUMMY1", executedSql.get());
    }

    @Test
    void zosColumnsReadDefaultValueNotTheSourceCode() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        // First statement is the primary-key lookup, second is the column list.
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            new ArrayList<>(),
            rows(),
            rows(row("NAME", "ID_NBR", "TYPENAME", "INTEGER", "NULLS", "N", "DEFAULT", "",
                     "LENGTH", 4, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        assertEquals(1, columns.size());
        assertEquals("ID_NBR", columns.get(0).getName());
        assertNull(columns.get(0).getColumn_default(), "empty DEFAULTVALUE means no default");
    }

    /**
     * TYPENAME is blank for a large part of this catalog, every one of those
     * columns having COLTYPE set. Falling back to COLTYPE keeps the type in the
     * generated DDL; without it the column came out with the type missing and
     * the character default unquoted.
     */
    @Test
    void zosBlankTypeNameFallsBackToColType() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(row("NAME", "MODIFY_USER_ID", "TYPENAME", "", "COLTYPE", "CHAR    ",
                     "NULLS", "N", "DEFAULT", "SOMEUSER", "DEFAULT_SOURCE", "1",
                     "LENGTH", 8, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "DROPPED_TABLES");

        assertEquals("CHAR(8)", columns.get(0).getData_type(),
            "a blank TYPENAME must fall back to COLTYPE, or the DDL loses the type");
        assertEquals("'SOMEUSER'", columns.get(0).getColumn_default(),
            "the character default is quoted once the type is known");
    }

    @Test
    void zosColumnQuerySelectsDefaultValueAliasedAsDefault() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(row("NAME", "REUSE_COPY_ID", "TYPENAME", "INTEGER", "NULLS", "Y", "DEFAULT", "-1",
                     "DEFAULT_SOURCE", "4", "LENGTH", 4, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "STATEMENT_TABLE");

        assertEquals("-1", columns.get(0).getColumn_default());
        String columnSql = captured.get(1);
        assertTrue(columnSql.contains("DEFAULTVALUE AS DEFAULT"),
            "z/OS keeps the value in DEFAULTVALUE; DEFAULT is only a source code");
        // LOB length lives in LENGTH2: LENGTH holds the 4-byte descriptor.
        assertTrue(columnSql.contains("LENGTH2"), "a LOB's real maximum is in LENGTH2");
    }

    @Test
    void zosObjectListingReadsRoutinesRatherThanMissingSyscatProcedures() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        // listObjects starts from listTables, then appends routines.
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(row("NAME", "ITEM", "TYPE", "T", "REMARKS", "")),
            rows(row("NAME", "SOME_PROC", "'PROCEDURE'", "'PROCEDURE'"))));

        agent.listObjects("SYSPROC");

        assertTrue(captured.stream().anyMatch(sql -> sql.contains("FROM SYSIBM.SYSROUTINES WHERE SCHEMA = ?")),
            "expected a SYSROUTINES lookup, saw " + captured);
        assertTrue(captured.stream().noneMatch(sql -> sql.contains("SYSCAT.PROCEDURES")));
    }

    @Test
    void zosObjectListingKeepsFunctionsOutOfTheProcedureList() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(row("NAME", "ITEM", "TYPE", "T", "REMARKS", "")),
            rows(row("NAME", "REGSP", "OBJ_TYPE", "PROCEDURE"))));

        List<ObjectInfo> objects = agent.listObjects("SYSTOOLS");

        // Both functions and procedures live in SYSIBM.SYSROUTINES, but this
        // method labels every row it returns 'PROCEDURE'. Without the filter a
        // schema holding both reports its functions as procedures: SYSTOOLS has
        // 13 functions and 1 procedure, and the unfiltered query returned 14 rows.
        String routineSql = captured.stream()
            .filter(sql -> sql.contains("SYSIBM.SYSROUTINES"))
            .findFirst()
            .orElseThrow(() -> new AssertionError("no SYSROUTINES lookup, saw " + captured));
        assertTrue(routineSql.contains("ROUTINETYPE = 'P'"), routineSql);
        assertEquals(1, objects.stream().filter(o -> "PROCEDURE".equals(o.getObject_type())).count());
    }

    @Test
    void zosViewSourceReadsStatementBecauseTextIsUnusedOnZos() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(row("TEXT", "CREATE VIEW APP.ORDER_VIEW AS SELECT 1 AS ID FROM SYSIBM.SYSDUMMY1"))));

        ObjectSource source = agent.getObjectSource("APP", "ORDER_VIEW", "VIEW");

        assertEquals("CREATE VIEW APP.ORDER_VIEW AS SELECT 1 AS ID FROM SYSIBM.SYSDUMMY1", source.getSource());
        String sql = captured.get(0);
        assertTrue(sql.contains("FROM SYSIBM.SYSVIEWS WHERE CREATOR = ?"), sql);
        // SYSVIEWS.TEXT and SEQNO are documented as "not used" on z/OS, and a live
        // catalog confirms it: all 648 views have TEXT blank and STATEMENT filled.
        // Reading TEXT returned an empty source for every view.
        assertTrue(sql.contains("SUBSTR(STATEMENT,1,32704)"), sql);
        assertFalse(sql.contains("TEXT"), "SYSVIEWS.TEXT is empty on z/OS");
    }

    @Test
    void zosRoutineSourceReadsSysroutinesWithSchemaColumn() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(row("TEXT", "BEGIN SELECT 1 FROM SYSIBM.SYSDUMMY1; END"))));

        ObjectSource source = agent.getObjectSource("APP", "MY_PROC", "PROCEDURE");

        assertEquals("BEGIN SELECT 1 FROM SYSIBM.SYSDUMMY1; END", source.getSource());
        String sql = captured.get(0);
        assertTrue(sql.contains("FROM SYSIBM.SYSROUTINES WHERE SCHEMA = ?"), sql);
        assertFalse(sql.contains("SYSCAT.ROUTINES"), sql);
    }

    @Test
    void zosConstrainedTableListingFiltersInMemoryInsteadOfQueryingSyscat() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        // The z/OS table listing selects NAME, TYPE, REMARKS.
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(
                row("NAME", "ITEM", "TYPE", "T", "REMARKS", ""),
                row("NAME", "ORDER_VIEW", "TYPE", "V", "REMARKS", ""),
                row("NAME", "ORDER_TBL", "TYPE", "T", "REMARKS", ""))));

        List<TableInfo> tables = agent.listTables("APP",
            new MetadataListConstraints("ITEM", 10, null, List.of("TABLE")));

        assertEquals(1, tables.size());
        assertEquals("ITEM", tables.get(0).getName());
        assertTrue(captured.stream().noneMatch(sql -> sql.contains("SYSCAT")),
            "the z/OS listing must never reach SYSCAT: " + captured);
    }

    @Test
    void zosTableListingLabelsEveryTypeCodeItAdmits() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(
                row("NAME", "BASE_TABLE", "TYPE", "T", "REMARKS", ""),
                row("NAME", "ORDER_VIEW", "TYPE", "V", "REMARKS", ""),
                row("NAME", "ORDER_ALIAS", "TYPE", "A", "REMARKS", ""),
                row("NAME", "SALES_MQT", "TYPE", "M", "REMARKS", ""),
                row("NAME", "XML_AUX", "TYPE", "X", "REMARKS", ""),
                row("NAME", "SESSION_TMP", "TYPE", "G", "REMARKS", ""),
                row("NAME", "XML_IMPLICIT", "TYPE", "P", "REMARKS", ""),
                row("NAME", "ORD_HIST", "TYPE", "H", "REMARKS", ""),
                row("NAME", "ORD_ARCH", "TYPE", "R", "REMARKS", ""),
                row("NAME", "ORD_CLONE", "TYPE", "C", "REMARKS", ""),
                row("NAME", "ORD_ACCEL", "TYPE", "D", "REMARKS", ""))));

        List<TableInfo> tables = agent.listTables("APP");

        // Pin every code in ZOS_TABLE_TYPES. A code with no branch in
        // zosTableType reaches the client as a bare letter; "G" did exactly that
        // and was additionally dropped by any table-type filter.
        assertEquals("TABLE", tables.get(0).getTable_type());
        assertEquals("VIEW", tables.get(1).getTable_type());
        assertEquals("ALIAS", tables.get(2).getTable_type());
        assertEquals("MATERIALIZED VIEW", tables.get(3).getTable_type());
        assertEquals("AUXILIARY TABLE", tables.get(4).getTable_type());
        assertEquals("GLOBAL TEMPORARY TABLE", tables.get(5).getTable_type(),
            "the G label must end in TABLE so type filtering keeps the row");
        assertEquals("TABLE", tables.get(6).getTable_type(), "P is an XML implicit table");
        assertEquals("HISTORY TABLE", tables.get(7).getTable_type());
        assertEquals("ARCHIVE TABLE", tables.get(8).getTable_type());
        assertEquals("CLONE TABLE", tables.get(9).getTable_type());
        assertEquals("ACCELERATOR TABLE", tables.get(10).getTable_type());
    }

    /**
     * Every label has to survive the "tables only" filter. MetadataListConstraints
     * normalises a type by looking for MATERIALIZED/VIEW/TABLE and leaves anything
     * else untouched, after which it matches no filter and the row disappears - so
     * a label like "HISTORY" would look fine unfiltered and vanish as soon as the
     * user narrowed the tree.
     */
    @Test
    void zosArchiveAndHistoryTablesSurviveATableTypeFilter() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(
                row("NAME", "ORD_HIST", "TYPE", "H", "REMARKS", ""),
                row("NAME", "ORD_ARCH", "TYPE", "R", "REMARKS", ""),
                row("NAME", "ORD_CLONE", "TYPE", "C", "REMARKS", ""),
                row("NAME", "ORD_ACCEL", "TYPE", "D", "REMARKS", ""),
                row("NAME", "BASE_TABLE", "TYPE", "T", "REMARKS", ""))));

        List<TableInfo> tables = agent.listTables("APP",
            new MetadataListConstraints(null, null, null, List.of("TABLE")));

        assertEquals(5, tables.size(), "H/R/C/D are tables and must not be filtered out");
    }

    @Test
    void zosGlobalTemporaryTableSurvivesATableTypeFilter() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(
                row("NAME", "SESSION_TMP", "TYPE", "G", "REMARKS", ""),
                row("NAME", "BASE_TABLE", "TYPE", "T", "REMARKS", ""))));

        List<TableInfo> tables = agent.listTables("APP",
            new MetadataListConstraints(null, null, null, List.of("TABLE")));

        // MetadataListConstraints normalises a type by looking for TABLE/VIEW, so
        // a bare "G" or a "GLOBAL TEMPORARY" label would be filtered out here
        // while still appearing in the unfiltered listing.
        assertEquals(2, tables.size(), "a global temporary table is still a table");
        assertEquals("SESSION_TMP", tables.get(0).getName());
        assertEquals("BASE_TABLE", tables.get(1).getName());
    }

    @Test
    void zosForeignKeysResolveTheReferencedColumnFromThePrimaryIndex() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(
                row("RELNAME", "FK_MULTI", "REFTBNAME", "PARENT_TABLE",
                    "FK_COL", "PARENT_KEY_A", "REF_COL", "PARENT_KEY_A"),
                row("RELNAME", "FK_MULTI", "REFTBNAME", "PARENT_TABLE",
                    "FK_COL", "PARENT_KEY_B", "REF_COL", "PARENT_KEY_B"),
                // The referenced table has no primary constraint in the catalog, so
                // the referenced column stays empty instead of dropping the row.
                row("RELNAME", "FK_NO_PK", "REFTBNAME", "NO_PK_TABLE",
                    "FK_COL", "NO_PK_KEY", "REF_COL", ""))));

        List<ForeignKeyInfo> keys = agent.listForeignKeys("APP", "ITEM");

        assertEquals(3, keys.size());
        assertEquals("PARENT_TABLE", keys.get(0).getRef_table());
        assertEquals("PARENT_KEY_A", keys.get(0).getRef_column());
        assertEquals("PARENT_KEY_B", keys.get(1).getRef_column());
        assertEquals("NO_PK_TABLE", keys.get(2).getRef_table());
        assertEquals("", keys.get(2).getRef_column());
    }

    @Test
    void zosForeignKeyLookupUsesThePrimaryIndexNotSysRelIxname() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured, rows()));

        agent.listForeignKeys("APP", "ITEM");

        String sql = captured.get(0);
        // Nearly every SYSRELS row on this subsystem has a blank IXNAME, so the
        // referenced column has to come from the primary index of the referenced table.
        assertTrue(sql.contains("UNIQUERULE = 'P'"), sql);
        assertTrue(sql.contains("K.COLSEQ = F.COLSEQ"), sql);
        assertFalse(sql.contains("R.IXNAME"), sql);
        // The parent is identified by schema and name. Resolving by name alone and
        // picking one owner with MIN(TBCREATOR) matched 4 real foreign keys to a
        // different table, whose primary key has other columns in those positions.
        assertTrue(sql.contains("I.TBCREATOR = R.REFTBCREATOR"), sql);
        assertFalse(sql.contains("MIN(TBCREATOR)"), sql);
        assertFalse(sql.contains("GROUP BY TBNAME"), sql);
        // A single round trip: the previous version issued one query per relationship.
        assertEquals(1, captured.size());
    }

    @Test
    void zosCharacterDefaultsAreQuotedButNumericDefaultsAreNot() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                row("NAME", "FLAG_IND", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", "N", "DEFAULT_SOURCE", "1",
                    "LENGTH", 1, "SCALE", 0, "REMARKS", ""),
                row("NAME", "CODE_NBR", "TYPENAME", "SMALLINT", "NULLS", "N",
                    "DEFAULT", "1", "DEFAULT_SOURCE", "1",
                    "LENGTH", 2, "SCALE", 0, "REMARKS", ""),
                row("NAME", "ID_NBR", "TYPENAME", "INTEGER", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 4, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        // Bare "N" would produce DEFAULT N in DDL, which z/OS rejects with -104.
        assertEquals("'N'", columns.get(0).getColumn_default());
        assertEquals("1", columns.get(1).getColumn_default());
        assertNull(columns.get(2).getColumn_default());
    }

    /**
     * The source code in DEFAULT decides how DEFAULTVALUE is read, so a blank value
     * means different things: no default under 'N', a real blank default under '1'.
     * Reading the value alone loses that distinction in both directions.
     */
    @Test
    void zosBlankDefaultValueIsAbsentUnderNButKeptUnderConstant() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                // 'N' = no default. DEFAULTVALUE is filler, so this is not a value.
                row("NAME", "NO_DEFAULT", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 10, "SCALE", 0, "REMARKS", ""),
                // 'Y' with NULLS='Y' = DEFAULT NULL.
                row("NAME", "NULL_DEFAULT", "TYPENAME", "VARCHAR", "NULLS", "Y",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 20, "SCALE", 0, "REMARKS", ""),
                // 'Y' with NULLS='N' = NOT NULL WITH DEFAULT, which is the type's
                // default: an empty string for a varying-length character column.
                // 26998 columns in a live catalog carry this combination.
                row("NAME", "TYPE_DEFAULT", "TYPENAME", "VARCHAR", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 20, "SCALE", 0, "REMARKS", ""),
                // The numeric form of the same combination is a zero, not ''.
                row("NAME", "NUMERIC_TYPE_DEFAULT", "TYPENAME", "INTEGER", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 4, "SCALE", 0, "REMARKS", ""),
                // '1' = constant. A single blank is the real value of a CHAR column,
                // so it has to survive as ' ' rather than collapse to absent.
                row("NAME", "BLANK_CONSTANT", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", " ", "DEFAULT_SOURCE", "1",
                    "LENGTH", 1, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        assertNull(columns.get(0).getColumn_default(), "N means there is no default");
        assertEquals("NULL", columns.get(1).getColumn_default(), "Y with NULLS=Y is DEFAULT NULL");
        assertEquals("''", columns.get(2).getColumn_default(),
            "Y with NULLS=N is NOT NULL WITH DEFAULT: the type's default");
        assertEquals("0", columns.get(3).getColumn_default(),
            "the type default of a numeric column is zero");
        assertEquals("' '", columns.get(4).getColumn_default(), "a blank constant is real data");
    }

    /**
     * z/OS stores DATE, TIME and TIMESTMP defaults as bare text. Bare, those are
     * arithmetic or a syntax error: 1900-01-01 evaluates to 1898, and 00.00.00
     * fails with -104. They have to be quoted like character values.
     */
    /**
     * z/OS catalog type codes are not SQL type names. Passing them through put
     * {@code TIMESTMP}, {@code VARG(10)} and {@code VARBIN(4)} into generated DDL,
     * which z/OS rejects: -204 for the unknown name and -104 for the length form.
     * A LOB also came out as {@code CLOB(4)} because LENGTH is the descriptor and
     * the real maximum is in LENGTH2.
     */
    @Test
    void zosColumnTypesAreTranslatedFromCatalogSpellingToSql() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                row("NAME", "LOAD_TS", "TYPENAME", "TIMESTMP", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 10, "SCALE", 6, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "DOC_CLOB", "TYPENAME", "CLOB", "NULLS", "Y",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 4, "SCALE", 0, "LENGTH2", 2097152, "REMARKS", ""),
                row("NAME", "LONG_TXT", "TYPENAME", "LONGVAR", "NULLS", "Y",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 4028, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "BIN_COL", "TYPENAME", "VARBIN", "NULLS", "Y",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 16, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "AMOUNT", "TYPENAME", "DECIMAL", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 11, "SCALE", 2, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "RATIO", "TYPENAME", "FLOAT", "NULLS", "Y",
                    "DEFAULT", "", "DEFAULT_SOURCE", "N",
                    "LENGTH", 8, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        assertEquals("TIMESTAMP(6)", columns.get(0).getData_type(),
            "TIMESTMP is not a SQL type; the precision is in SCALE");
        assertEquals("CLOB(2097152)", columns.get(1).getData_type(),
            "a LOB's length is LENGTH2, not the 4-byte descriptor in LENGTH");
        assertEquals("VARCHAR(4028)", columns.get(2).getData_type(),
            "LONGVAR maps to VARCHAR");
        assertEquals("VARBINARY(16)", columns.get(3).getData_type(),
            "VARBIN maps to VARBINARY");
        assertEquals("DECIMAL(11,2)", columns.get(4).getData_type());
        assertEquals("DOUBLE", columns.get(5).getData_type(),
            "LENGTH 8 is double precision; FLOAT(n) is not valid on z/OS");
    }

    /**
     * A NOT NULL column with no constant default still carries one on z/OS:
     * {@code DEFAULT='Y'} with {@code NULLS='N'} means NOT NULL WITH DEFAULT,
     * where the value is the type's own default. Reporting it as absent dropped
     * that from 26998 columns in a live catalog.
     */
    @Test
    void zosNotNullWithDefaultCarriesTheTypeDefault() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                row("NAME", "CHG_TS", "TYPENAME", "TIMESTMP", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 10, "SCALE", 6, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "CHG_DATE", "TYPENAME", "DATE", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 4, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "TOTAL_QTY", "TYPENAME", "INTEGER", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 4, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "NOTE_TXT", "TYPENAME", "VARCHAR", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "Y",
                    "LENGTH", 40, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        assertEquals("CURRENT TIMESTAMP", columns.get(0).getColumn_default());
        assertEquals("CURRENT DATE", columns.get(1).getColumn_default());
        assertEquals("0", columns.get(2).getColumn_default());
        assertEquals("''", columns.get(3).getColumn_default());
    }

    /**
     * The remaining default source codes that carry meaning: S and U are special
     * registers that must stay unquoted, and 5/6 are hex and UX constants that
     * have to keep their bit-string form.
     */
    @Test
    void zosSpecialRegisterAndHexDefaultsKeepTheirExpressionForm() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                row("NAME", "UPDATED_BY", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "S",
                    "LENGTH", 10, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "MODIFIED_BY", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "U",
                    "LENGTH", 10, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""),
                row("NAME", "BITS", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", "0000", "DEFAULT_SOURCE", "5",
                    "LENGTH", 2, "SCALE", 0, "LENGTH2", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        // Quoting these would turn the register into the literal 'CURRENT SQLID'.
        assertEquals("CURRENT SQLID", columns.get(0).getColumn_default());
        assertEquals("SESSION_USER", columns.get(1).getColumn_default());
        assertEquals("X'0000'", columns.get(2).getColumn_default());
    }

    @Test
    void zosTemporalDefaultsAreQuotedBecauseBareTextIsNotALiteral() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                row("NAME", "START_DATE", "TYPENAME", "DATE", "NULLS", "N",
                    "DEFAULT", "1900-01-01", "DEFAULT_SOURCE", "1",
                    "LENGTH", 4, "SCALE", 0, "REMARKS", ""),
                row("NAME", "OPEN_TIME", "TYPENAME", "TIME", "NULLS", "N",
                    "DEFAULT", "00.00.00", "DEFAULT_SOURCE", "1",
                    "LENGTH", 3, "SCALE", 0, "REMARKS", ""),
                row("NAME", "LOAD_TS", "TYPENAME", "TIMESTMP", "NULLS", "N",
                    "DEFAULT", "1900-01-01-01.01.01.000001", "DEFAULT_SOURCE", "1",
                    "LENGTH", 10, "SCALE", 6, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        assertEquals("'1900-01-01'", columns.get(0).getColumn_default());
        assertEquals("'00.00.00'", columns.get(1).getColumn_default());
        assertEquals("'1900-01-01-01.01.01.000001'", columns.get(2).getColumn_default());
    }

    /**
     * A blank DEFAULTVALUE under a code that is neither 'N' nor 'Y' is still
     * "no default" for a non-character type. The catalog has many such temporal
     * columns (codes E/F/Q/R/X, all TIMESTMP) and VARCHAR ones under '1';
     * rendering them as DEFAULT '' produces DDL that fails, because '' is not a
     * valid TIMESTAMP literal (SQLCODE -180). A character column keeps its blank
     * default, which is why the type decides.
     */
    @Test
    void zosBlankValueIsAbsentForNonCharacterTypes() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(
                // 'E' is a generated column with no constant default; the value is
                // filler, not an empty timestamp.
                row("NAME", "ROW_CHANGE_TS", "TYPENAME", "TIMESTMP", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "E",
                    "LENGTH", 10, "SCALE", 6, "REMARKS", ""),
                // A VARCHAR under '1' with no text is a constant empty string,
                // which is a valid literal and must be kept.
                row("NAME", "JCLPDS", "TYPENAME", "VARCHAR", "NULLS", "N",
                    "DEFAULT", "", "DEFAULT_SOURCE", "1",
                    "LENGTH", 44, "SCALE", 0, "REMARKS", ""),
                // A blank CHAR default is real data and must survive.
                row("NAME", "FLAG_IND", "TYPENAME", "CHAR", "NULLS", "N",
                    "DEFAULT", " ", "DEFAULT_SOURCE", "1",
                    "LENGTH", 1, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "ITEM");

        assertNull(columns.get(0).getColumn_default(),
            "an empty TIMESTMP default must not render as DEFAULT ''");
        assertEquals("''", columns.get(1).getColumn_default(),
            "an empty VARCHAR default is a valid empty string");
        assertEquals("' '", columns.get(2).getColumn_default(),
            "a blank CHAR default is a real value");
    }

    /**
     * 'a' marks a special register: the text is already an SQL expression. Quoting
     * it would turn CURRENT SQLID into the string literal 'CURRENT SQLID'.
     */
    @Test
    void zosSpecialRegisterDefaultIsNotQuoted() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(row("NAME", "UPDATED_BY", "TYPENAME", "VARCHAR", "NULLS", "Y",
                     "DEFAULT", "CURRENT SQLID", "DEFAULT_SOURCE", "a",
                     "LENGTH", 128, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "T");

        assertEquals("CURRENT SQLID", columns.get(0).getColumn_default());
    }

    @Test
    void zosColumnQuerySelectsBothTheValueAndItsSourceCode() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(), rows()));

        agent.getColumns("APP", "ITEM");

        String sql = captured.get(1);
        // The source code is required to read the value, so both columns are selected.
        assertTrue(sql.contains("DEFAULTVALUE AS DEFAULT"), sql);
        assertTrue(sql.contains("DEFAULT AS DEFAULT_SOURCE"), sql);
    }

    @Test
    void zosDefaultsDoubleEmbeddedQuotes() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(),
            rows(row("NAME", "QUOTED", "TYPENAME", "VARCHAR", "NULLS", "Y",
                     "DEFAULT", "it's", "DEFAULT_SOURCE", "1",
                     "LENGTH", 20, "SCALE", 0, "REMARKS", ""))));

        List<ColumnInfo> columns = agent.getColumns("APP", "T");

        assertEquals("'it''s'", columns.get(0).getColumn_default());
    }

    @Test
    void disconnectClearsTheCatalogChoiceSoAPooledAgentDoesNotLeakIt() throws Exception {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);

        invokeDisconnect(agent);

        assertFalse(readZosCatalog(agent), "a reused agent must not stay on the z/OS surface");
    }

    // --- helpers -----------------------------------------------------------

    /**
     * Every UNIQUERULE code that makes an index unique, and the one that must not.
     *
     * <p>Measured against a live catalog: C and R always carry a UNIQUE
     * constraint, P carries a PRIMARY KEY one (or none, because P only means
     * "unique with no nullable key"), and U/X/G carry none but are unique by
     * construction. N is the code DB2 uses for a declared non-unique index - the
     * 4.7M-row sample has one distinct key per row, yet the rule stays N and no
     * constraint exists, so the data being unique is a coincidence of the data,
     * not a property of the N code.
     */
    @Test
    void zosUniqueIndexRulesCoverTheCodesThatAreActuallyUnique() {
        Db2Agent agent = new Db2Agent();
        zosCatalog(agent);
        List<String> captured = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(captured,
            rows(
                row("NAME", "IX_P", "UNIQUERULE", "P", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", "P"),
                row("NAME", "IX_U", "UNIQUERULE", "U", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", null),
                row("NAME", "IX_C", "UNIQUERULE", "C", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", "U"),
                row("NAME", "IX_X", "UNIQUERULE", "X", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", null),
                row("NAME", "IX_R", "UNIQUERULE", "R", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", "U"),
                row("NAME", "IX_G", "UNIQUERULE", "G", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", null),
                row("NAME", "IX_N", "UNIQUERULE", "N", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", null),
                row("NAME", "IX_D", "UNIQUERULE", "D", "COLNAME", "A", "COLSEQ", 1, "ORDERING", "A", "TYPE", null))));

        List<IndexInfo> indexes = agent.listIndexes("APP", "ITEM");

        for (IndexInfo index : indexes) {
            boolean expectedUnique = switch (index.getName()) {
                case "IX_N", "IX_D" -> false;
                default -> true;
            };
            assertEquals(expectedUnique, index.getIs_unique(), index.getName());
        }
    }

    private static void zosCatalog(Db2Agent agent) {
        try {
            Field field = Db2Agent.class.getDeclaredField("zosCatalog");
            field.setAccessible(true);
            field.set(agent, true);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * The z/OS flag must come from the driver profile and nothing else.
     *
     * <p>An earlier version probed the catalog, treating a missing
     * SYSIBM.SYSSCHEMATA as proof of z/OS. A LUW user without SELECT on that
     * view failed the probe too, and because SYSIBM.SYSTABLES also exists on
     * LUW the fallback query succeeded and the connection was misclassified.
     * These tests pin the profile-only rule so the probe cannot come back.
     */
    @Test
    void zosFlagFollowsTheDriverProfile() throws Exception {
        Db2Agent agent = new Db2Agent();
        agent.afterConnect(paramsWithProfile("db2-zos"), statementConnection(new AtomicReference<>(), new ArrayList<>(), rows()));
        assertTrue(readZosCatalog(agent), "db2-zos must select the z/OS catalog surface");
    }

    @Test
    void luwProfileIsNotTreatedAsZos() throws Exception {
        Db2Agent agent = new Db2Agent();
        agent.afterConnect(paramsWithProfile("db2"), statementConnection(new AtomicReference<>(), new ArrayList<>(), rows()));
        assertFalse(readZosCatalog(agent), "the LUW profile must keep the LUW catalog surface");
    }

    @Test
    void missingProfileFallsBackToLuw() throws Exception {
        // agent_connect_params sends "" when driver_profile is absent, so this is
        // the shape a connection created outside the UI arrives with.
        for (String profile : new String[] { null, "", "   " }) {
            Db2Agent agent = new Db2Agent();
            agent.afterConnect(paramsWithProfile(profile), statementConnection(new AtomicReference<>(), new ArrayList<>(), rows()));
            assertFalse(readZosCatalog(agent), "profile " + (profile == null ? "null" : "\"" + profile + "\"") + " must fall back to LUW");
        }
    }

    @Test
    void zosProfileMatchIgnoresCaseAndSurroundingSpace() throws Exception {
        Db2Agent agent = new Db2Agent();
        agent.afterConnect(paramsWithProfile("  DB2-ZOS  "), statementConnection(new AtomicReference<>(), new ArrayList<>(), rows()));
        assertTrue(readZosCatalog(agent));
    }

    private static ConnectParams paramsWithProfile(String driverProfile) {
        ConnectParams params = new ConnectParams();
        params.setDriver_profile(driverProfile);
        return params;
    }

    private static boolean readZosCatalog(Db2Agent agent) throws Exception {
        Field field = Db2Agent.class.getDeclaredField("zosCatalog");
        field.setAccessible(true);
        return (boolean) field.get(agent);
    }

    private static void invokeDisconnect(Db2Agent agent) throws Exception {
        Method method = com.dbx.agent.AbstractJdbcAgent.class.getDeclaredMethod("afterDisconnect");
        method.setAccessible(true);
        method.invoke(agent);
    }

    private static Connection statementConnection(
        AtomicReference<String> lastSql,
        List<String> captured,
        ResultSet resultSet
    ) {
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                String sql = String.valueOf(args[0]);
                lastSql.set(sql);
                captured.add(sql);
                return resultSet;
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    /**
     * Each prepared statement consumes the next result set. The SQL a branch
     * chose is recorded per call, which is what these tests assert on.
     */
    private static Connection sequentialPreparedConnection(List<String> captured, ResultSet... resultSets) {
        int[] next = {0};
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("prepareStatement".equals(name)) {
                String sql = String.valueOf(args[0]);
                captured.add(sql);
                int index = Math.min(next[0]++, resultSets.length - 1);
                ResultSet resultSet = resultSets[index];
                return proxy(PreparedStatement.class, (stmtMethod, stmtArgs) -> {
                    String m = stmtMethod.getName();
                    if ("setString".equals(m) || "setObject".equals(m) || "setInt".equals(m)) {
                        return null;
                    }
                    if ("executeQuery".equals(m)) {
                        return resultSet;
                    }
                    if ("close".equals(m)) {
                        return null;
                    }
                    return defaultValue(stmtMethod.getReturnType());
                });
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    @SafeVarargs
    private static ResultSet rows(Map<String, Object>... rows) {
        int[] index = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] < rows.length;
            }
            if ("getString".equals(name)) {
                Map<String, Object> current = rows[Math.max(index[0], 0)];
                if (args[0] instanceof Number) {
                    int column = ((Number) args[0]).intValue() - 1;
                    String key = current.keySet().stream().skip(column).findFirst().orElse(null);
                    Object value = current.get(key);
                    return value == null ? null : String.valueOf(value);
                }
                Object value = current.get(args[0]);
                return value == null ? null : String.valueOf(value);
            }
            if ("getObject".equals(name)) {
                Map<String, Object> current = rows[Math.max(index[0], 0)];
                if (args[0] instanceof Number) {
                    int column = ((Number) args[0]).intValue() - 1;
                    String key = current.keySet().stream().skip(column).findFirst().orElse(null);
                    return current.get(key);
                }
                return current.get(args[0]);
            }
            if ("close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Map<String, Object> row(Object... values) {
        Map<String, Object> row = new LinkedHashMap<>();
        for (int i = 0; i + 1 < values.length; i += 2) {
            row.put(String.valueOf(values[i]), values[i + 1]);
        }
        return row;
    }

    /** Single-column position-based row, for queries that select just one column. */
    private static Map<String, Object> value(Object single) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("COL_1", single);
        return row;
    }

    private interface MethodHandler {
        Object handle(Method method, Object[] args) throws Exception;
    }

    private static <T> T proxy(Class<T> type, MethodHandler handler) {
        InvocationHandler invocationHandler = (proxy, method, args) -> handler.handle(method, args);
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, invocationHandler));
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
}

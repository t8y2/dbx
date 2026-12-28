package com.dbx.agent;

import java.util.List;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class DdlBuilderDefaultTest {

    @Test
    void nulFreeDefaultsPassThroughUnchanged() {
        ColumnInfo padded = new ColumnInfo("padded", "INTEGER", true, " 42 ", false);
        String ddl = DdlBuilder.buildTableDdl("root", "test_table", List.of(padded), List.of(), List.of());
        Assertions.assertFalse(ddl.contains("\0"), "DDL must not contain NUL bytes");
        Assertions.assertTrue(ddl.contains("DEFAULT  42 "), "NUL-free defaults must not be trimmed");
    }

    @Test
    void nulTruncatedDefaultsAreTrimmedAndDroppedWhenEmpty() {
        ColumnInfo padded = new ColumnInfo("padded", "INTEGER", true, " 42 \0pad", false);
        ColumnInfo empty = new ColumnInfo("empty_default", "INTEGER", true, "\0junk", false);
        String ddl = DdlBuilder.buildTableDdl("root", "test_table", List.of(padded, empty), List.of(), List.of());
        Assertions.assertTrue(ddl.contains("DEFAULT 42"));
        Assertions.assertFalse(ddl.contains("DEFAULT pad"));
        Assertions.assertTrue(ddl.contains("\"empty_default\" INTEGER"));
        Assertions.assertFalse(ddl.contains("\"empty_default\" INTEGER NOT NULL DEFAULT"));
    }

    @Test
    void lvarcharKeepsItsLengthAndMoneyItsPrecisionOnlyWhereSupported() {
        ColumnInfo note = new ColumnInfo("note", "LVARCHAR", true, null, false);
        note.setCharacter_maximum_length(2048);
        ColumnInfo price = new ColumnInfo("price", "MONEY", true, null, false);
        price.setNumeric_precision(16);
        price.setNumeric_scale(2);
        List<ColumnInfo> columns = List.of(note, price);

        String informix = DdlBuilder.buildTableDdl(
            "root", "orders", columns, List.of(), List.of(), List.of(), false, false, null, false, false, true
        );
        Assertions.assertTrue(informix.contains("\"note\" LVARCHAR(2048)"), informix);
        Assertions.assertTrue(informix.contains("\"price\" MONEY(16, 2)"), informix);

        String others = DdlBuilder.buildTableDdl("root", "orders", columns, List.of(), List.of());
        Assertions.assertFalse(others.contains("MONEY("), others);
    }

    @Test
    void keyDirectionsRenderIntoPrimaryKeyAndSecondaryIndexes() {
        IndexInfo primaryKey = new IndexInfo(
            "PRIMARY_KEY", List.of("a", "b"), true, true,
            null, null, null, null, null
        );
        primaryKey.setKey_directions(List.of("ASC", "DESC"));
        IndexInfo secondary = new IndexInfo(
            "idx_lookup", List.of("slip_number", "slip_input_date"), true, false,
            null, null, null, null, null
        );
        secondary.setKey_directions(List.of("DESC", "DESC"));
        IndexInfo ascendingOnly = new IndexInfo(
            "idx_created", List.of("customer_id", "created_at"), false, false,
            null, null, null, null, null
        );
        ascendingOnly.setKey_directions(List.of("asc", "ASC"));

        String ddl = DdlBuilder.buildTableDdl(
            "root", "orders", List.of(), List.of(primaryKey, secondary, ascendingOnly), List.of()
        );

        Assertions.assertTrue(ddl.contains("PRIMARY KEY (\"a\", \"b\" DESC)"), ddl);
        Assertions.assertTrue(ddl.contains("(\"slip_number\" DESC, \"slip_input_date\" DESC)"), ddl);
        Assertions.assertTrue(ddl.contains("(\"customer_id\", \"created_at\")"), ddl);
        Assertions.assertFalse(ddl.contains(" ASC"), "ASC is the default and must stay implicit: " + ddl);
    }

    @Test
    void spannerSearchIndexesRenderAsCreateSearchIndex() {
        IndexInfo searchIndex = new IndexInfo(
            "idx_search", List.of("tokenfull", "tokenngram"), false, false,
            null, "SEARCH", null, null, null
        );
        IndexInfo uniqueIndex = new IndexInfo(
            "idx_unique", List.of("code"), true, false,
            null, null, null, null, null
        );

        String ddl = DdlBuilder.buildTableDdl("root", "demo", List.of(), List.of(searchIndex, uniqueIndex), List.of());

        Assertions.assertTrue(ddl.contains("CREATE SEARCH INDEX \"idx_search\" ON \"root\".\"demo\" (\"tokenfull\", \"tokenngram\");"), ddl);
        Assertions.assertFalse(ddl.contains("UNIQUE SEARCH"), "Spanner has no CREATE UNIQUE SEARCH INDEX grammar: " + ddl);
        Assertions.assertFalse(ddl.contains("USING SEARCH"), "Spanner has no CREATE INDEX ... USING clause: " + ddl);
        Assertions.assertTrue(ddl.contains("CREATE UNIQUE INDEX \"idx_unique\""), ddl);
    }

    @Test
    void inlineCommentsRenderMySqlStyleClausesWithoutCommentOnStatements() {
        ColumnInfo id = new ColumnInfo("id", "INT", false, null, true, null, "order's 主键", null, null, null);
        ColumnInfo note = new ColumnInfo("note", "VARCHAR", true, null, false, null, "   ", null, null, 64);

        String ddl = DdlBuilder.buildTableDdl(
            "app`db",
            "orders`tab",
            List.of(id, note),
            List.of(),
            List.of(),
            List.of(),
            true,
            true,
            "table's 注释",
            false,
            true
        );

        Assertions.assertEquals(
            "CREATE TABLE `app``db`.`orders``tab` (\n"
                + "  `id` INT NOT NULL COMMENT 'order''s 主键',\n"
                + "  `note` VARCHAR(64),\n"
                + "  PRIMARY KEY (`id`)\n"
                + ") COMMENT='table''s 注释';\n",
            ddl
        );
        Assertions.assertFalse(ddl.contains("COMMENT ON"), ddl);
    }
}

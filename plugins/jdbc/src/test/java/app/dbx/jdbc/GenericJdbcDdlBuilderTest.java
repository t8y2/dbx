package app.dbx.jdbc;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

class GenericJdbcDdlBuilderTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Test
    void kingbaseMysqlQuotesIdentifiersWithoutRewritingLiteralText() {
        ArrayNode columns = MAPPER.createArrayNode();
        columns.addObject().put("name", "a`b").put("data_type", "int").put("is_primary_key", true)
            .put("comment", "keep \"quotes\"");
        String ddl = GenericJdbcDdlBuilder.buildTableDdl("app", "order", columns, MAPPER.createArrayNode(),
            MAPPER.createArrayNode(), null, true);
        assertEquals("CREATE TABLE `app`.`order` (\n  `a``b` int,\n  PRIMARY KEY (`a``b`)\n);\n"
            + "\nCOMMENT ON COLUMN `app`.`order`.`a``b` IS 'keep \"quotes\"';\n", ddl);
    }

    @Test
    void buildTableDdlIncludesTableAndColumnCommentsWithEscaping() {
        ArrayNode columns = MAPPER.createArrayNode();
        ObjectNode id = MAPPER.createObjectNode();
        id.put("name", "id");
        id.put("data_type", "INTEGER");
        id.put("is_nullable", false);
        id.put("is_primary_key", true);
        id.put("comment", "owner's 主键\0");
        columns.add(id);

        ObjectNode title = MAPPER.createObjectNode();
        title.put("name", "title\"name");
        title.put("data_type", "VARCHAR");
        title.put("character_maximum_length", 64);
        title.put("is_nullable", true);
        title.put("is_primary_key", false);
        title.put("comment", "第一行\n第二行");
        columns.add(title);

        ObjectNode blank = MAPPER.createObjectNode();
        blank.put("name", "note");
        blank.put("data_type", "TEXT");
        blank.put("is_nullable", true);
        blank.put("is_primary_key", false);
        blank.put("comment", "   ");
        columns.add(blank);

        ArrayNode indexes = MAPPER.createArrayNode();
        ObjectNode secondary = MAPPER.createObjectNode();
        secondary.put("name", "idx_title");
        secondary.put("is_primary", false);
        secondary.put("is_unique", false);
        secondary.putArray("columns").add("title\"name");
        indexes.add(secondary);

        String ddl = GenericJdbcDdlBuilder.buildTableDdl(
            "public",
            "orders",
            columns,
            indexes,
            MAPPER.createArrayNode(),
            "table's 订单表\0"
        );

        assertEquals(
            "CREATE TABLE \"public\".\"orders\" (\n"
                + "  \"id\" INTEGER NOT NULL,\n"
                + "  \"title\"\"name\" VARCHAR(64),\n"
                + "  \"note\" TEXT,\n"
                + "  PRIMARY KEY (\"id\")\n"
                + ");\n"
                + "\nCOMMENT ON TABLE \"public\".\"orders\" IS 'table''s 订单表';"
                + "\nCOMMENT ON COLUMN \"public\".\"orders\".\"id\" IS 'owner''s 主键';"
                + "\nCOMMENT ON COLUMN \"public\".\"orders\".\"title\"\"name\" IS '第一行\n第二行';\n"
                + "\nCREATE INDEX \"idx_title\" ON \"public\".\"orders\" (\"title\"\"name\");\n",
            ddl
        );
        assertFalse(ddl.contains("\0"), ddl);
    }

    @Test
    void buildTableDdlOmitsCommentStatementsWhenAllCommentsAreBlank() {
        ArrayNode columns = MAPPER.createArrayNode();
        ObjectNode id = MAPPER.createObjectNode();
        id.put("name", "id");
        id.put("data_type", "INTEGER");
        id.put("is_nullable", false);
        id.put("is_primary_key", true);
        id.put("comment", "  ");
        columns.add(id);

        String ddl = GenericJdbcDdlBuilder.buildTableDdl(
            "public",
            "plain_items",
            columns,
            MAPPER.createArrayNode(),
            MAPPER.createArrayNode(),
            "   "
        );

        assertEquals(
            "CREATE TABLE \"public\".\"plain_items\" (\n"
                + "  \"id\" INTEGER NOT NULL,\n"
                + "  PRIMARY KEY (\"id\")\n"
                + ");\n",
            ddl
        );
        assertFalse(ddl.contains("COMMENT ON"), ddl);
    }
}

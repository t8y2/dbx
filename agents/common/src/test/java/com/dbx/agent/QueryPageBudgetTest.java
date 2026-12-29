package com.dbx.agent;

import com.google.gson.GsonBuilder;
import com.google.gson.ToNumberPolicy;
import com.google.gson.reflect.TypeToken;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.math.BigDecimal;
import java.sql.DriverManager;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

class QueryPageBudgetTest {
    private record Vector(List<Object> row, long bytes) {}

    @Test
    void wideDecimalsAreReturnedAsSingleRows() throws Exception {
        try (var conn = DriverManager.getConnection("jdbc:h2:mem:page_budget_decimal")) {
            conn.createStatement().execute("CREATE TABLE sample (n DECIMAL(20000,0))");
            BigDecimal value = new BigDecimal("1" + "2".repeat(19999));
            try (var insert = conn.prepareStatement("INSERT INTO sample VALUES (?)")) {
                insert.setBigDecimal(1, value);
                for (int i = 0; i < 3; i++) insert.executeUpdate();
            }
            var options = new QueryPageOptions(100, 10, 100, 0);
            options.setMaxPageBytes(500);
            var executor = JdbcExecutor.current();
            var page = executor.executePage(conn, "SELECT n FROM sample", null, null, null,
                options, executor::defaultResultValue);
            int count = 0;
            while (true) {
                assertEquals(page.getRows().isEmpty() ? 0 : 1, page.getRows().size());
                for (var row : page.getRows()) {
                    assertEquals(value, row.get(0));
                    count++;
                }
                if (!page.getHas_more()) break;
                page = executor.fetchPage(page.getSession_id(), 100);
            }
            assertEquals(3, count);
        }
    }

    @Test
    void fullRowPageDoesNotDecodeTheNextRow() throws Exception {
        try (var conn = DriverManager.getConnection("jdbc:h2:mem:page_budget_prefetch")) {
            var options = new QueryPageOptions(1, 1, 100, 0);
            options.setMaxPageBytes(10000);
            var executor = JdbcExecutor.current();
            var decoded = new AtomicInteger();
            var page = executor.executePage(conn, "SELECT X FROM SYSTEM_RANGE(1,3)", null, null, null,
                options, (rows, index, type) -> {
                    decoded.incrementAndGet();
                    return executor.defaultResultValue(rows, index, type);
                });
            try {
                assertEquals(1, decoded.get());
                assertEquals(1, page.getRows().size());
            } finally {
                executor.closeQuerySession(page.getSession_id());
            }
        }
    }

    @Test
    void usesSharedBudgetVectors() throws Exception {
        String json = Files.readString(Path.of("../query-page-budget-vectors.json"));
        List<Vector> vectors = new GsonBuilder().setObjectToNumberStrategy(ToNumberPolicy.BIG_DECIMAL)
            .create().fromJson(json, new TypeToken<List<Vector>>() {}.getType());
        for (Vector vector : vectors) {
            assertEquals(vector.bytes(), QueryPageBudget.rowBytes(vector.row()), vector.row().toString());
        }
        assertEquals(Long.MAX_VALUE, QueryPageBudget.add(Long.MAX_VALUE - 1, 2));
    }

    @Test
    void fetchSizeOverridePreservesPageContract() {
        QueryPageOptions original = new QueryPageOptions(20, 5, 100, 30, true);
        original.setMaxPageBytes(512);
        QueryPageOptions copy = original.withFetchSize(null);
        assertEquals(512, copy.getMaxPageBytes());
        assertEquals(true, copy.getDeferLobs());
        assertEquals(5, original.getFetchSize());
    }
}

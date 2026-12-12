package com.dbx.agent.oceanbaseoracle;

import java.sql.CallableStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import static com.dbx.agent.oceanbaseoracle.PlDebugTestJdbc.*;
import static org.junit.jupiter.api.Assertions.*;

class PlDebugCursorOutputsTest {
    @Test void collectorOwnsClaimedResultsAndCleanupClosesOnlyUnclaimedHandles() throws Exception {
        var firstCloses = new AtomicInteger();
        var secondCloses = new AtomicInteger();
        ResultSet first = proxy(ResultSet.class, (method, args) -> {
            if (method.getName().equals("close")) firstCloses.incrementAndGet();
            return empty(method.getReturnType());
        });
        ResultSet second = proxy(ResultSet.class, (method, args) -> {
            if (method.getName().equals("close")) secondCloses.incrementAndGet();
            return empty(method.getReturnType());
        });
        CallableStatement call = proxy(CallableStatement.class, (method, args) -> {
            if (method.getName().equals("getObject")) return (int)args[0] == 1 ? first : second;
            throw new AssertionError("Only public output getters are needed: " + method.getName());
        });
        var outputs = new PlDebugCursorOutputs(call, List.of(1, 2));
        assertSame(first, outputs.take(1));
        first.close();
        outputs.close(); outputs.close();
        assertEquals(1, firstCloses.get()); assertEquals(1, secondCloses.get());
        assertTrue(outputs.closeConfirmed());
    }

    @Test void failedCollectorCloseIsNotRetriedThroughAnAliasedOutput() throws Exception {
        var closes = new AtomicInteger();
        ResultSet rows = proxy(ResultSet.class, (method, args) -> {
            if (method.getName().equals("close")) { closes.incrementAndGet(); throw new SQLException("original close failed", "HY000"); }
            return empty(method.getReturnType());
        });
        CallableStatement call = proxy(CallableStatement.class, (method, args) -> method.getName().equals("getObject") ? rows : empty(method.getReturnType()));
        try (var outputs = new PlDebugCursorOutputs(call, List.of(1, 2))) {
            assertSame(rows, outputs.take(1));
            assertThrows(SQLException.class, rows::close);
        }
        assertEquals(1, closes.get());
    }

    @Test void unclaimedCloseFailureIsReportedOnceWithoutInventingAConnectionFault() throws Exception {
        var closes = new AtomicInteger();
        SQLException failure = new SQLException("cursor close failed", "HY000", 1237);
        ResultSet rows = proxy(ResultSet.class, (method, args) -> {
            if (method.getName().equals("close")) { closes.incrementAndGet(); throw failure; }
            return empty(method.getReturnType());
        });
        CallableStatement call = proxy(CallableStatement.class, (method, args) -> method.getName().equals("getObject") ? rows : empty(method.getReturnType()));
        var outputs = new PlDebugCursorOutputs(call, List.of(1, 2));
        assertSame(failure, assertThrows(SQLException.class, outputs::close));
        outputs.close();
        assertEquals(1, closes.get()); assertFalse(outputs.closeConfirmed());
        assertFalse(PlConnectionErrors.connectionFailure(failure));
    }
}

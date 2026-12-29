package com.dbx.agent.oceanbaseoracle;

import java.sql.CallableStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Collections;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Set;

/** 仅通过公开 JDBC 接口释放本次调用尚未交给结果采集器的游标。 */
final class PlDebugCursorOutputs implements AutoCloseable {
    private final CallableStatement call;
    private final List<Integer> indices;
    private final Set<Integer> claimed = new HashSet<>();
    private final Set<ResultSet> handled = Collections.newSetFromMap(new IdentityHashMap<>());
    private boolean closed;
    private boolean closeConfirmed;

    PlDebugCursorOutputs(CallableStatement call, List<Integer> indices) {
        this.call = call;
        this.indices = List.copyOf(indices);
    }

    Object take(int index) throws SQLException {
        Object value = call.getObject(index);
        claimed.add(index);
        if (value instanceof ResultSet rows) handled.add(rows);
        return value;
    }

    boolean closeConfirmed() { return closeConfirmed; }

    @Override public void close() throws SQLException {
        if (closed) return;
        closed = true;
        SQLException failure = null;
        for (int index : indices) {
            if (claimed.contains(index)) continue;
            try {
                Object value = call.getObject(index);
                // 已交给采集器的句柄由采集器报告释放状态，不重试其关闭请求。
                if (value instanceof ResultSet rows && handled.add(rows)) rows.close();
            } catch (SQLException error) {
                if (failure == null) failure = error; else failure.addSuppressed(error);
            } catch (RuntimeException error) {
                var cleanup = new SQLException("Cursor output cleanup failed", error);
                if (failure == null) failure = cleanup; else failure.addSuppressed(cleanup);
            }
        }
        if (failure != null) throw failure;
        closeConfirmed = true;
    }
}

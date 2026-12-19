package com.dbx.agent.oceanbaseoracle;

import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.PlDebugStartRequest;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.sql.Types;
import java.util.LinkedHashMap;
import java.util.Map;

final class PlRoutineCall {
    private PlRoutineCall() {}

    private static boolean connectionFailure(Throwable error) {
        return PlConnectionErrors.connectionFailure(error);
    }

    private static boolean confirmedCancellation(Throwable error, JdbcExecutor.NativeOperation operation) {
        if (!(error instanceof SQLTimeoutException sql) || sql.getErrorCode() != 600 || !"70100".equals(sql.getSQLState()) || connectionFailure(error)) return false;
        try { operation.checkCancelled(); return false; }
        catch (java.util.concurrent.CancellationException cancelled) { return true; }
    }

    static Map<String, Object> execute(Connection connection, PlDebugStartRequest request) throws SQLException {
        return execute(connection, request, Connection::close);
    }

    static Map<String, Object> execute(Connection connection, PlDebugStartRequest request, OceanBaseLobStatements.ConnectionDiscarder discard) throws SQLException {
        JdbcExecutor executor = JdbcExecutor.current();
        try (var operation = executor.beginNativeOperation()) {
            PlDebugTarget.Plan plan;
            try {
                operation.checkCancelled();
                plan = PlDebugTarget.resolveOrdinary(connection, PlDebugTarget.owner(connection, request.getSchema()), request);
                operation.checkCancelled();
            } catch (SQLException | IllegalArgumentException | java.util.concurrent.CancellationException error) {
                if (connectionFailure(error)) return Map.of("executionOutcome", "not_started", "executionError", error.getMessage(), "connectionSafety", "unverified");
                return Map.of("executionOutcome", "not_started", "executionError", error.getMessage());
            }
            var result = new LinkedHashMap<String, Object>();
            var unread = plan.unread("unavailable");
            result.put("outParams", unread.outParams());
            result.put("outParamsState", unread.state());
            result.put("returnValue", unread.returnValue());
            var cache = PlDebugResultCache.ordinary();
            String outputError = null;
            boolean outputEnabled = false;
            JdbcExecutor.TrackedStatement<CallableStatement> setupStatement = null;
            try (var setup = executor.trackStatement(connection.prepareCall("BEGIN DBMS_OUTPUT.DISABLE; DBMS_OUTPUT.ENABLE(NULL); END;"))) {
                setupStatement = setup;
                executor.applyStatementTimeout(setup.statement());
                setup.statement().execute();
                outputEnabled = true;
            } catch (SQLException error) { outputError = error.getMessage(); if (connectionFailure(error)) result.put("connectionSafety", "unverified"); }
            if (setupStatement != null && !setupStatement.closeConfirmed()) result.put("resourcesReleased", false);
            boolean dispatched = false;
            boolean executeReturned = false;
            JdbcExecutor.TrackedStatement<CallableStatement> targetStatement = null;
            PlDebugCursorOutputs cursorOutputs = null;
            try (var tracked = executor.trackStatement(connection.prepareCall(plan.ordinarySql()))) {
                targetStatement = tracked;
                if ("unverified".equals(result.get("connectionSafety"))) throw new SQLException("Output setup reported a connection failure", "08007");
                operation.checkCancelled();
                CallableStatement call = tracked.statement();
                executor.applyStatementTimeout(call);
                if (PlDebugTarget.requiresTypedLobConnection(request)) OceanBaseLobStatements.configure(call);
                int codeIndex = plan.bind(call);
                call.registerOutParameter(codeIndex, Types.INTEGER);
                call.registerOutParameter(codeIndex + 1, Types.VARCHAR);
                operation.checkCancelled();
                dispatched = true;
                call.execute();
                executeReturned = true;
                cursorOutputs = new PlDebugCursorOutputs(call, plan.cursorOutputIndices());
                try (var cursorRead = cursorOutputs) {
                    result.put("executionOutcome", "succeeded");
                    result.put("executionStage", "returned");
                    result.put("businessCode", 0);
                    result.put("businessError", null);
                    int phase = plan.phase(call);
                    if (phase < 2) throw new SQLException("The ordinary call returned no successful result-transfer phase");
                    int code = call.getInt(codeIndex);
                    if (call.wasNull()) throw new SQLException("The ordinary call returned no execution receipt");
                    String businessError = call.getString(codeIndex + 1);
                    var values = plan.read(call, phase, cache, cursorRead, JdbcExecutor.DEFAULT_MAX_ROWS);
                    result.put("outParams", values.outParams());
                    result.put("outParamsState", values.state());
                    result.put("returnValue", values.returnValue());
                    if (values.connectionSafety() != null) result.put("connectionSafety", values.connectionSafety());
                    if (values.locatorReleaseState() != null) {
                        result.put("locatorReleaseState", values.locatorReleaseState());
                        result.put("resourcesReleased", false);
                    }
                    if (values.error() != null) result.put("resultError", values.error());
                    if (phase >= 2 && code != 0) result.put("resultError", businessError);
                }
            } catch (SQLException | RuntimeException error) {
                if (!"succeeded".equals(result.get("executionOutcome"))) {
                    boolean cancelled = !executeReturned && confirmedCancellation(error, operation);
                    boolean sqlFailure = dispatched && !executeReturned && error instanceof SQLException sql
                        && !(sql instanceof SQLTimeoutException) && sql.getErrorCode() > 0 && sql.getErrorCode() != 1013
                        && sql.getSQLState() != null && !sql.getSQLState().equals("70100") && !sql.getSQLState().startsWith("HYT")
                        && !connectionFailure(error);
                    result.put("executionOutcome", !dispatched ? "not_started" : cancelled ? "cancelled" : sqlFailure ? "failed" : "unknown");
                    if (sqlFailure) {
                        var sql = (SQLException)error;
                        result.put("executionStage", "unknown");
                        result.put("businessCode", sql.getErrorCode() == 1403 ? 100 : -sql.getErrorCode());
                    }
                    result.put("executionError", error.getMessage());
                } else result.put("resultError", error.getMessage());
                if (connectionFailure(error)) result.put("connectionSafety", "unverified");
            } finally {
                if (targetStatement != null && !targetStatement.closeConfirmed() || cursorOutputs != null && !cursorOutputs.closeConfirmed()) {
                    result.put("resourcesReleased", false);
                    result.put("releaseError", "The original statement or returned cursor could not be released");
                }
                var fields = new java.util.ArrayList<Map<?, ?>>();
                if (result.get("outParams") instanceof java.util.List<?> outputs) for (Object output : outputs) if (output instanceof Map<?, ?> field) fields.add(field);
                if (result.get("returnValue") instanceof Map<?, ?> field) fields.add(field);
                for (Map<?, ?> field : fields) {
                    Map<?, ?> ref = field.get("resultRef") instanceof Map<?, ?> value ? value : Map.of();
                    if ("unknown".equals(field.get("cursorReleaseState")) || "unknown".equals(field.get("locatorReleaseState"))
                        || "unknown".equals(ref.get("cursorReleaseState")) || "unknown".equals(ref.get("locatorReleaseState"))) result.put("resourcesReleased", false);
                    if ("unverified".equals(field.get("connectionSafety")) || "unverified".equals(ref.get("connectionSafety"))) result.put("connectionSafety", "unverified");
                }
                if ("unverified".equals(result.get("connectionSafety"))) outputError = "Connection safety or result resource release could not be confirmed; DBMS_OUTPUT was not read";
                if (outputError == null) {
                    StringBuilder output = new StringBuilder();
                    boolean complete = false;
                    JdbcExecutor.TrackedStatement<CallableStatement> outputStatement = null;
                    try (var tracked = executor.trackStatement(connection.prepareCall("BEGIN DBMS_OUTPUT.GET_LINE(?, ?); END;"))) {
                        outputStatement = tracked;
                        var call = tracked.statement();
                        executor.applyStatementTimeout(call);
                        call.registerOutParameter(1, Types.VARCHAR);
                        call.registerOutParameter(2, Types.INTEGER);
                        for (int count = 0; count < 256; count++) {
                            operation.checkCancelled();
                            call.execute();
                            if (call.getInt(2) != 0) { complete = true; break; }
                            String line = call.getString(1);
                            if (line == null) line = "";
                            if (output.length() + line.length() + 1 > 65_536) break;
                            output.append(line).append('\n');
                        }
                    } catch (SQLException | java.util.concurrent.CancellationException error) { outputError = error.getMessage(); if (connectionFailure(error)) result.put("connectionSafety", "unverified"); }
                    if (outputStatement != null && !outputStatement.closeConfirmed()) result.put("resourcesReleased", false);
                    result.put("output", output.toString());
                    result.put("outputComplete", complete && outputError == null);
                    result.put("outputTruncated", !complete && outputError == null);
                }
                if (outputEnabled && !"unverified".equals(result.get("connectionSafety"))) try (var tracked = executor.trackStatement(connection.prepareCall("BEGIN DBMS_OUTPUT.DISABLE; END;"))) {
                    tracked.statement().setQueryTimeout(2);
                    tracked.statement().execute();
                } catch (SQLException error) {
                    outputError = outputError == null ? error.getMessage() : outputError + "; " + error.getMessage();
                    if (connectionFailure(error)) result.put("connectionSafety", "unverified");
                }
                if (outputError != null) { result.put("outputError", outputError); result.put("outputComplete", false); }
            }
            result.put("resultData", cache.snapshotData());
            result.put("executionStopped", java.util.Set.of("not_started", "succeeded", "failed", "cancelled").contains(result.get("executionOutcome")));
            result.put("resourcesReleased", !Boolean.FALSE.equals(result.get("resourcesReleased")) && !"unverified".equals(result.get("connectionSafety")));
            if ("unverified".equals(result.get("connectionSafety"))) {
                try { discard.discard(connection); } catch (SQLException closeError) { result.put("releaseError", closeError.getMessage()); }
            }
            return result;
        }
    }
}

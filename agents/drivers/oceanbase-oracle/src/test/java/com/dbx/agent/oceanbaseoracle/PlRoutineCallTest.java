package com.dbx.agent.oceanbaseoracle;

import org.junit.jupiter.api.Test;
import java.math.BigDecimal;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import static com.dbx.agent.oceanbaseoracle.PlDebugTestJdbc.*;
import static org.junit.jupiter.api.Assertions.*;

class PlRoutineCallTest {
    @Test void receiptGetterFailuresAfterExecuteKeepConfirmedBusinessSuccess() throws Exception {
        for (int slot : List.of(5, 8, 9)) {
            var executions = new java.util.concurrent.atomic.AtomicInteger();
            var result = run((method, args) -> {
                if (method.getName().equals("execute")) executions.incrementAndGet();
                if ((method.getName().equals("getInt") || method.getName().equals("getString")) && ((Integer)args[0]) == slot)
                    throw new SQLException("receipt decode failed", "HY000", 0);
                return targetDefault(method, args);
            });
            assertEquals("succeeded", result.get("executionOutcome"), "receipt slot " + slot);
            assertEquals("returned", result.get("executionStage"));
            assertEquals(0, result.get("businessCode"));
            assertEquals(true, result.get("executionStopped"));
            assertEquals(true, result.get("resourcesReleased"));
            assertEquals("unavailable", result.get("outParamsState"));
            assertNotNull(result.get("resultError"));
            assertEquals(1, executions.get());
        }
    }

    @Test void nativeApplicationErrorIsTerminalAndDoesNotReadFailedOutputs() throws Exception {
        var result = run((method, args) -> {
            if (method.getName().equals("execute")) throw new java.sql.SQLTransientConnectionException("ORA-20001: expected", "HY000", 20001);
            if (java.util.Set.of("getInt", "getString", "getObject", "getBigDecimal", "getClob", "getBlob").contains(method.getName())) throw new AssertionError("Failed statement OUT values are unavailable");
            return empty(method.getReturnType());
        });
        assertEquals("failed", result.get("executionOutcome"));
        assertEquals("unknown", result.get("executionStage"));
        assertEquals(-20001, result.get("businessCode"));
        assertNull(result.get("businessError"));
        assertTrue(result.get("executionError").toString().contains("ORA-20001"));
        assertEquals(true, result.get("executionStopped"));
        assertEquals(true, result.get("resourcesReleased"));
        assertEquals("unavailable", result.get("outParamsState"));
        assertEquals("unavailable", ((List<Map<String, Object>>)result.get("outParams")).get(0).get("state"));
    }

    @Test void onlyLocallyRequestedVerifiedOceanBaseCancellationIsTerminal() throws Exception {
        for (int scenario = 0; scenario < 6; scenario++) {
            int selected = scenario;
            var result = run((method, args) -> {
                if (method.getName().equals("execute")) {
                    if (selected != 1) com.dbx.agent.JdbcExecutor.INSTANCE.cancelActiveStatements();
                    SQLException failure = selected == 4 ? new SQLException("business error", "70100", 600)
                        : new java.sql.SQLTimeoutException("cancelled", selected == 3 ? "HY000" : "70100", selected == 2 ? 20001 : 600);
                    if (selected == 5) failure.setNextException(new java.sql.SQLRecoverableException("connection lost", "08006", 0));
                    throw failure;
                }
                return targetDefault(method, args);
            });
            assertEquals(scenario == 0 ? "cancelled" : "unknown", result.get("executionOutcome"));
            assertEquals(scenario == 0, result.get("executionStopped"));
            if (scenario == 5) assertEquals("unverified", result.get("connectionSafety"));
            else assertEquals(true, result.get("resourcesReleased"));
        }
    }

    @Test void collectionCancellationKeepsBusinessSuccessAndReleasesTheOriginalStatement() throws Exception {
        var result = run((method, args) -> {
            if (method.getName().equals("getBigDecimal")) {
                com.dbx.agent.JdbcExecutor.INSTANCE.cancelActiveStatements();
                throw new java.sql.SQLTimeoutException("collection cancelled", "70100", 600);
            }
            return targetDefault(method, args);
        });
        assertEquals("succeeded", result.get("executionOutcome"));
        assertEquals("partial", result.get("outParamsState"));
        assertEquals(false, result.get("outputComplete"));
        assertEquals(true, result.get("resourcesReleased"));
        assertEquals(true, result.get("executionStopped"));
    }

    @Test void closeFailureDoesNotEraseBusinessSuccessOrClaimResourcesReleased() throws Exception {
        var result = run((method, args) -> {
            if (method.getName().equals("close")) throw new SQLException("statement close failed");
            return targetDefault(method, args);
        });
        assertEquals("succeeded", result.get("executionOutcome"));
        assertNull(result.get("connectionSafety"));
        assertEquals(false, result.get("resourcesReleased"));
        assertNotNull(result.get("releaseError"));
    }

    private Map<String, Object> run(PlDebugTestJdbc.Handler target) throws Exception {
        var metadata = PlDebugTargetTest.overloaded();
        Connection connection = proxy(Connection.class, (method, args) -> switch (method.getName()) {
            case "prepareStatement" -> metadata.query((String) args[0]);
            case "prepareCall" -> ((String) args[0]).startsWith("DECLARE") ? proxy(CallableStatement.class, target)
                : proxy(CallableStatement.class, (m, a) -> m.getName().equals("getInt") ? 1 : empty(m.getReturnType()));
            case "commit", "rollback", "setAutoCommit", "setSavepoint" -> throw new AssertionError("Caller changed the transaction");
            default -> empty(method.getReturnType());
        });
        var request = PlDebugTargetTest.request("NUMBER");
        var preview = PlDebugTarget.prepareOrdinary(connection, request, System.nanoTime() + 30_000_000_000L);
        @SuppressWarnings("unchecked") var signature = (Map<String,Object>) ((Map<?,?>)((List<?>)preview.get("candidates")).getFirst()).get("signature");
        request.setTargetSignature(signature);
        return PlRoutineCall.execute(connection, request);
    }

    private static Object targetDefault(java.lang.reflect.Method method, Object[] args) {
        return switch (method.getName()) {
            case "getInt" -> (int) args[0] == 5 ? 3 : (int) args[0] == 8 ? 0 : 1;
            case "getBigDecimal" -> new BigDecimal("42");
            case "getString" -> (int) args[0] == 4 ? "out" : null;
            case "wasNull" -> false;
            default -> empty(method.getReturnType());
        };
    }
    @Test void ordinaryProductionCallKeepsExactValuesAndSeparatesCollectionFailure() throws Exception {
        for (boolean partial : List.of(false, true)) {
            var metadata = PlDebugTargetTest.overloaded();
            List<String> calls = new ArrayList<>();
            List<BigDecimal> inputs = new ArrayList<>();
            Connection connection = proxy(Connection.class, (method, args) -> switch (method.getName()) {
                case "prepareStatement" -> metadata.query((String) args[0]);
                case "prepareCall" -> {
                    String sql = (String) args[0]; calls.add(sql);
                    yield proxy(CallableStatement.class, (m, a) -> switch (m.getName()) {
                        case "setQueryTimeout" -> {
                            if (sql.startsWith("DECLARE")) throw new AssertionError("Routine must not have a driver deadline");
                            yield null;
                        }
                        case "setBigDecimal" -> { inputs.add((BigDecimal) a[1]); yield null; }
                        case "getInt" -> sql.contains("GET_LINE") ? 1 : (int) a[0] == 5 ? 3 : (int) a[0] == 8 ? 0 : 1;
                        case "getBigDecimal" -> { if (partial) throw new SQLException("OUT number transfer failed"); yield new BigDecimal("900719925474099312345678901234567890"); }
                        case "getString" -> (int) a[0] == 4 ? "" : null;
                        case "wasNull" -> false;
                        default -> empty(m.getReturnType());
                    });
                }
                case "commit", "rollback", "setAutoCommit", "setSavepoint" -> throw new AssertionError("Ordinary typed calls must preserve the original transaction");
                default -> empty(method.getReturnType());
            });
            var request = PlDebugTargetTest.request("NUMBER");
            var preview = PlDebugTarget.prepareOrdinary(connection, request, System.nanoTime() + 30_000_000_000L);
            @SuppressWarnings("unchecked") var signature = (Map<String,Object>) ((Map<?,?>)((List<?>)preview.get("candidates")).getFirst()).get("signature");
            request.setTargetSignature(signature);
            var result = PlRoutineCall.execute(connection, request);
            assertEquals("succeeded", result.get("executionOutcome"));
            assertEquals(true, result.get("outputComplete"));
            @SuppressWarnings("unchecked") var out = (List<Map<String,Object>>) result.get("outParams");
            if (partial) { assertEquals("error", out.getFirst().get("state")); assertEquals("partial", result.get("outParamsState")); }
            else assertEquals("900719925474099312345678901234567890", out.getFirst().get("value"));
            assertEquals("", out.getLast().get("value"));
            assertEquals(List.of(new BigDecimal("41"), new BigDecimal("1")), inputs);
            assertEquals(1, calls.stream().filter(sql -> sql.startsWith("DECLARE")).count());
            for (String sql : calls) for (String forbidden : List.of("DBMS_DEBUG", "SAVEPOINT", "ROLLBACK", "COMMIT")) assertFalse(sql.contains(forbidden), sql);
        }
    }

    @Test void missingPreparedSignatureIsNotDispatched() throws Exception {
        var fixture = PlDebugTargetTest.overloaded();
        var result = PlRoutineCall.execute(fixture.connection(), PlDebugTargetTest.request("NUMBER"));
        assertEquals("not_started", result.get("executionOutcome"));
        assertEquals(0, fixture.nativeCalls.get());
    }

    @Test void shortReadLimitIsSuspendedOnTheSamePinnedConnectionAndRestored() throws Exception {
        for (boolean explicitlyChanged : List.of(false, true)) {
            long unlimited = 3216672000000000L;
            long shortTimeout = 1_000_000L;
            long explicitTimeout = 9_000_000L;
            var timeoutMicros = new java.util.concurrent.atomic.AtomicLong();
            var writes = new ArrayList<Long>();
            var metadata = PlDebugTargetTest.overloaded();
            Connection connection = proxy(Connection.class, (method, args) -> switch (method.getName()) {
                case "prepareStatement" -> metadata.query((String) args[0]);
                case "createStatement" -> proxy(java.sql.Statement.class, (m, a) -> switch (m.getName()) {
                    case "execute" -> {
                        String sql = (String) a[0];
                        if (sql.startsWith("ALTER SESSION SET ob_query_timeout = ")) {
                            long next = Long.parseLong(sql.substring(sql.lastIndexOf(' ') + 1));
                            timeoutMicros.set(next);
                            writes.add(next);
                        }
                        yield false;
                    }
                    case "getUpdateCount" -> -1;
                    case "executeQuery" -> {
                        assertTrue(((String) a[0]).contains("TENANT_VIRTUAL_SESSION_VARIABLE"));
                        var position = new java.util.concurrent.atomic.AtomicInteger();
                        yield proxy(java.sql.ResultSet.class, (result, resultArgs) -> switch (result.getName()) {
                            case "next" -> position.getAndIncrement() == 0;
                            case "getLong" -> timeoutMicros.get();
                            default -> empty(result.getReturnType());
                        });
                    }
                    default -> empty(m.getReturnType());
                });
                case "prepareCall" -> {
                    String sql = (String) args[0];
                    yield proxy(CallableStatement.class, (m, a) -> {
                        if (sql.startsWith("DECLARE")) {
                            if ("setQueryTimeout".equals(m.getName())) throw new AssertionError("The target has a JDBC query deadline");
                            if ("execute".equals(m.getName())) assertEquals(explicitlyChanged ? explicitTimeout : unlimited, timeoutMicros.get());
                            return targetDefault(m, a);
                        }
                        return "getInt".equals(m.getName()) ? 1 : empty(m.getReturnType());
                    });
                }
                case "getAutoCommit" -> false;
                case "commit", "rollback", "setAutoCommit", "setSavepoint" -> throw new AssertionError("The routine changed the transaction");
                default -> empty(method.getReturnType());
            });
            var agent = new OceanBaseOracleAgent();
            com.dbx.agent.test.TestSupport.setPrivateConnection(agent, connection);
            agent.executeQuery("SELECT 1 FROM DUAL", null, new com.dbx.agent.ExecuteQueryOptions(10, null, 1));
            assertEquals(shortTimeout, timeoutMicros.get());
            var request = PlDebugTargetTest.request("NUMBER");
            var preview = PlDebugTarget.prepareOrdinary(connection, request, System.nanoTime() + 30_000_000_000L);
            @SuppressWarnings("unchecked") var signature = (Map<String,Object>) ((Map<?,?>)((List<?>)preview.get("candidates")).getFirst()).get("signature");
            request.setTargetSignature(signature);
            if (explicitlyChanged) timeoutMicros.set(explicitTimeout);
            assertEquals("succeeded", agent.plRoutineExecute(request).get("executionOutcome"));
            assertEquals(explicitlyChanged ? explicitTimeout : shortTimeout, timeoutMicros.get());
            assertEquals(explicitlyChanged ? List.of(shortTimeout) : List.of(shortTimeout, unlimited, shortTimeout), writes);
        }
    }

    @Test void inheritedTimeoutReadFailureDiscardsOnlyTheBrokenConnection() throws Exception {
        for (boolean disconnected : List.of(false, true)) {
            var closed = new java.util.concurrent.atomic.AtomicBoolean();
            var failure = disconnected ? new java.sql.SQLRecoverableException("connection lost", "08006", 0)
                : new SQLException("session variable is not visible", "42000", 942);
            Connection connection = proxy(Connection.class, (method, args) -> switch (method.getName()) {
                case "createStatement" -> proxy(java.sql.Statement.class, (statement, statementArgs) -> switch (statement.getName()) {
                    case "getUpdateCount" -> -1;
                    case "executeQuery" -> throw failure;
                    default -> empty(statement.getReturnType());
                });
                case "close" -> { closed.set(true); yield null; }
                case "prepareCall", "commit", "rollback" -> throw new AssertionError("Unexpected business or transaction action");
                default -> empty(method.getReturnType());
            });
            var agent = new OceanBaseOracleAgent();
            com.dbx.agent.test.TestSupport.setPrivateConnection(agent, connection);
            agent.executeQuery("SELECT 1 FROM DUAL", null, new com.dbx.agent.ExecuteQueryOptions(10, null, 1));

            var result = agent.plRoutineExecute(PlDebugTargetTest.request("NUMBER"));
            assertEquals("not_started", result.get("executionOutcome"));
            assertEquals(failure.getMessage(), result.get("executionError"));
            assertEquals(disconnected ? "unverified" : null, result.get("connectionSafety"));
            assertEquals(disconnected, closed.get());
        }
    }

    @Test void sourceChangedSincePreparationPreventsDispatch() throws Exception {
        var fixture = PlDebugTargetTest.overloaded();
        var request = PlDebugTargetTest.request("NUMBER");
        try (var connection = fixture.connection()) {
            var preview = PlDebugTarget.prepareOrdinary(connection, request, System.nanoTime() + 30_000_000_000L);
            @SuppressWarnings("unchecked")
            var signature = (Map<String, Object>) ((Map<?, ?>) ((List<?>) preview.get("candidates")).getFirst()).get("signature");
            request.setTargetSignature(signature);
            fixture.bodyText += "-- replaced while the tab was open";
            var result = PlRoutineCall.execute(connection, request);
            assertEquals("not_started", result.get("executionOutcome"));
            assertEquals(0, fixture.nativeCalls.get());
        }
    }

    @Test void preparationConnectionFailureDoesNotMakeTheOriginalSessionReusable() throws Exception {
        var fixture = PlDebugTargetTest.overloaded();
        fixture.failure = new java.sql.SQLRecoverableException("connection lost", "08006", 0);
        var request = PlDebugTargetTest.request("NUMBER");
        request.setTargetSignature(Map.of("signatureVersion", 2));
        var result = PlRoutineCall.execute(fixture.connection(), request);
        assertEquals("not_started", result.get("executionOutcome"));
        assertEquals("unverified", result.get("connectionSafety"));
        assertEquals(0, fixture.nativeCalls.get());
    }
}

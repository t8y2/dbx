package com.dbx.agent;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import java.util.function.Supplier;

public final class MultiSessionJsonRpcServer implements AutoCloseable {
    private static final String LEGACY_SESSION_ID = "__legacy__";
    static final int MAX_SESSIONS = 256;
    private static final int MAX_REQUEST_THREADS = 64;
    private static final int MAX_CLEANUP_THREADS = 16;
    private static final long MAINTENANCE_INTERVAL_MILLIS = 60_000L;

    private final Supplier<? extends DatabaseAgent> agentFactory;
    private final Supplier<? extends SessionRpcHandler> sessionHandlerFactory;
    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final ExecutorService requests;
    private final ExecutorService cleanup;
    private final JdbcConnectionPoolRegistry poolRegistry;
    private final Gson gson = new Gson();
    private final PrintStream protocolOutput = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    private final Object outputLock = new Object();
    private final Object maintenanceLock = new Object();
    private final AtomicBoolean closed = new AtomicBoolean();
    private ScheduledExecutorService maintenance;
    private boolean blobBindStatements;
    private boolean nativeJobSessions;
    private boolean nativeLegacyJobs;
    private boolean exactMetadataIdentity;
    private boolean routineInspection;
    private boolean nativePlDebug;
    private boolean nativeValueOperationStatus;
    private boolean nativeBreakpointOperationStatus;
    private boolean nativeRetainedResults;

    public MultiSessionJsonRpcServer(Supplier<? extends DatabaseAgent> agentFactory) {
        this(agentFactory, new JdbcConnectionPoolRegistry(), RuntimeLimits.defaults());
    }

    MultiSessionJsonRpcServer(
        Supplier<? extends DatabaseAgent> agentFactory,
        JdbcConnectionPoolRegistry.PoolSettings poolSettings
    ) {
        this(agentFactory, new JdbcConnectionPoolRegistry(poolSettings), RuntimeLimits.defaults());
    }

    MultiSessionJsonRpcServer(
        Supplier<? extends DatabaseAgent> agentFactory,
        JdbcConnectionPoolRegistry.PoolSettings poolSettings,
        RuntimeLimits runtimeLimits
    ) {
        this(agentFactory, new JdbcConnectionPoolRegistry(poolSettings), runtimeLimits);
    }

    private MultiSessionJsonRpcServer(
        Supplier<? extends DatabaseAgent> agentFactory,
        JdbcConnectionPoolRegistry poolRegistry,
        RuntimeLimits runtimeLimits
    ) {
        this.agentFactory = agentFactory;
        this.sessionHandlerFactory = null;
        this.poolRegistry = poolRegistry;
        this.requests = boundedExecutor(runtimeLimits.maximumRequestThreads, "dbx-agent-request");
        this.cleanup = boundedExecutor(runtimeLimits.maximumCleanupThreads, "dbx-agent-cleanup");
    }

    private MultiSessionJsonRpcServer(Supplier<? extends SessionRpcHandler> sessionHandlerFactory, boolean customHandler) {
        this.agentFactory = null;
        this.sessionHandlerFactory = sessionHandlerFactory;
        this.poolRegistry = new JdbcConnectionPoolRegistry();
        RuntimeLimits runtimeLimits = RuntimeLimits.defaults();
        this.requests = boundedExecutor(runtimeLimits.maximumRequestThreads, "dbx-agent-request");
        this.cleanup = boundedExecutor(runtimeLimits.maximumCleanupThreads, "dbx-agent-cleanup");
    }

    /** Creates a protocol v2 server for a non-JDBC, session-scoped agent. */
    public static MultiSessionJsonRpcServer forSessionHandlers(Supplier<? extends SessionRpcHandler> sessionHandlerFactory) {
        return new MultiSessionJsonRpcServer(sessionHandlerFactory, true);
    }

    public static MultiSessionJsonRpcServer withBlobBindings(Supplier<? extends DatabaseAgent> agentFactory) {
        MultiSessionJsonRpcServer server = new MultiSessionJsonRpcServer(agentFactory);
        server.blobBindStatements = true;
        return server;
    }

    public static MultiSessionJsonRpcServer withNativeJobSessions(Supplier<? extends DatabaseAgent> agentFactory) {
        MultiSessionJsonRpcServer server = new MultiSessionJsonRpcServer(agentFactory);
        server.nativeJobSessions = true;
        return server;
    }

    public static MultiSessionJsonRpcServer withNativeLegacyJobs(Supplier<? extends DatabaseAgent> agentFactory, boolean blobBindings) {
        MultiSessionJsonRpcServer server = new MultiSessionJsonRpcServer(agentFactory);
        server.nativeLegacyJobs = true;
        server.blobBindStatements = blobBindings;
        return server;
    }

    public MultiSessionJsonRpcServer withExactMetadataIdentity() {
        exactMetadataIdentity = true;
        return this;
    }

    public MultiSessionJsonRpcServer withRoutineInspection() {
        routineInspection = true;
        return this;
    }

    /** Opt in only after implementing native calls, stable start IDs and no helper DDL. */
    public MultiSessionJsonRpcServer withNativePlDebug() {
        return withNativePlDebug(false);
    }

    public MultiSessionJsonRpcServer withNativePlDebug(boolean valueOperationStatus) {
        nativePlDebug = true;
        nativeValueOperationStatus = valueOperationStatus;
        return this;
    }

    public MultiSessionJsonRpcServer withBreakpointOperationStatus() {
        nativeBreakpointOperationStatus = true;
        return this;
    }

    public MultiSessionJsonRpcServer withRetainedPlDebugResults() {
        nativeRetainedResults = true;
        return this;
    }

    public void run() {
        synchronized (outputLock) {
            protocolOutput.println("{\"ready\":true}");
            protocolOutput.flush();
        }
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                JsonObject request = JsonParser.parseString(line).getAsJsonObject();
                String method = request.get("method").getAsString();
                try {
                    JsonRpcServer.validateTypedDebugWire(line, request);
                } catch (AgentRpcError error) {
                    writeResponse(errorResponse(request.get("id"), error));
                    continue;
                }
                if (AgentProtocol.METHOD_SHUTDOWN.equals(method)) {
                    writeResponse(handleRequest(request));
                    return;
                }
                executeRequest(request, this::writeResponse);
            }
        } catch (Exception e) {
            throw new RuntimeException(e);
        } finally {
            try {
                close();
            } finally {
                poolRegistry.awaitDedicatedDrain();
            }
        }
    }

    String handleRequest(String line) {
        JsonObject request = JsonParser.parseString(line).getAsJsonObject();
        try {
            JsonRpcServer.validateTypedDebugWire(line, request);
        } catch (AgentRpcError error) {
            return gson.toJson(errorResponse(request.get("id"), error));
        }
        return gson.toJson(handleRequest(request));
    }

    void executeRequest(JsonObject request, Consumer<JsonObject> responseConsumer) {
        Runnable finish = () -> {};
        String method = request.get("method").getAsString();
        try {
            if (AgentProtocol.METHOD_PL_ROUTINE_EXECUTE.equals(method)) {
                if (!routineInspection) throw new IllegalArgumentException("Ordinary routines are unavailable");
                JsonObject params = request.getAsJsonObject("params");
                // Reserve the operation on intake. The request executor may run a
                // later cancellation before it starts this execution worker.
                finish = session(requiredSessionId(params)).acceptRoutine(requiredRoutineId(params));
            }
            Runnable accepted = finish;
            requests.execute(() -> {
                try {
                    responseConsumer.accept(handleRequest(request));
                } finally {
                    accepted.run();
                }
            });
        } catch (RejectedExecutionException error) {
            finish.run();
            responseConsumer.accept(errorResponse(request.get("id"), AgentRpcError.backpressure("request", error)));
        } catch (Exception error) {
            finish.run();
            responseConsumer.accept(errorResponse(request.get("id"), error));
        }
    }

    private static String requiredRoutineId(JsonObject params) {
        JsonElement value = params.get("routineExecutionId");
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
            throw new IllegalArgumentException("Routine execution requires an operation identity");
        }
        String id = value.getAsString();
        if (id.isEmpty() || id.length() > 128) {
            throw new IllegalArgumentException("Routine execution requires an operation identity");
        }
        return id;
    }

    private JsonObject handleRequest(JsonObject request) {
        JsonElement id = request.get("id");
        String method = request.get("method").getAsString();
        JsonObject params = request.has("params") && request.get("params").isJsonObject()
            ? request.getAsJsonObject("params")
            : new JsonObject();
        JsonObject response = new JsonObject();
        response.addProperty("jsonrpc", "2.0");
        response.add("id", id);
        try {
            Object result;
            if (AgentProtocol.METHOD_HANDSHAKE.equals(method)) {
                if (sessionHandlerFactory == null) {
                    AgentProtocol.HandshakeResult handshake = AgentProtocol.withNativePlDebug(
                        AgentProtocol.multiSessionJdbcHandshakeResult(blobBindStatements, nativeJobSessions, nativeLegacyJobs),
                        nativePlDebug, nativeValueOperationStatus, nativeBreakpointOperationStatus, nativeRetainedResults);
                    handshake = AgentProtocol.withExactMetadataIdentity(handshake, exactMetadataIdentity);
                    result = AgentProtocol.withOrdinaryRoutines(handshake, routineInspection);
                } else {
                    result = customHandshake();
                }
            } else if (AgentProtocol.METHOD_OPEN_SESSION.equals(method)) {
                result = openSession(requiredSessionId(params), params);
            } else if (AgentProtocol.METHOD_CLOSE_SESSION.equals(method)) {
                result = closeSession(requiredSessionId(params));
            } else if (AgentProtocol.METHOD_VALIDATE_SESSION.equals(method)) {
                result = session(requiredSessionId(params)).handle("validate_connection", params);
            } else if (AgentProtocol.METHOD_PL_ROUTINE_CANCEL.equals(method)) {
                String operation = requiredRoutineId(params);
                boolean requested = session(requiredSessionId(params)).cancelRoutine(operation);
                result = Map.of("routineExecutionId", operation, "requested", requested);
            } else if (AgentProtocol.METHOD_CANCEL_SESSION.equals(method)) {
                session(requiredSessionId(params)).cancel();
                result = Collections.singletonMap("ok", true);
            } else if (AgentProtocol.METHOD_TEST_CONNECTION.equals(method)) {
                result = sessionHandlerFactory == null
                    ? new JsonRpcServer(agentFactory.get()).dispatchForRuntime(method, params)
                    : testSession(params);
            } else if (AgentProtocol.METHOD_CONNECT.equals(method)) {
                closeSession(LEGACY_SESSION_ID);
                result = openSession(LEGACY_SESSION_ID, params);
            } else if (AgentProtocol.METHOD_DISCONNECT.equals(method)) {
                result = closeSession(LEGACY_SESSION_ID);
            } else if (AgentProtocol.METHOD_SHUTDOWN.equals(method)) {
                result = Collections.singletonMap("ok", true);
            } else {
                String sessionId = params.has("agentSessionId") ? params.get("agentSessionId").getAsString() : LEGACY_SESSION_ID;
                result = session(sessionId).handle(method, params);
            }
            response.add("result", gson.toJsonTree(result));
        } catch (Throwable error) {
            response.add("error", AgentRpcError.toJson(error, method, stringOrNull(params, "agentSessionId")));
        }
        return response;
    }

    private Object openSession(String sessionId, JsonObject params) throws Exception {
        if (sessions.size() >= MAX_SESSIONS && !sessions.containsKey(sessionId)) {
            throw AgentRpcError.backpressure(
                "connect",
                new IllegalStateException("Agent session limit reached: " + MAX_SESSIONS)
            );
        }
        Session session;
        if (sessionHandlerFactory != null) {
            session = new Session(sessionHandlerFactory.get());
        } else {
            DatabaseAgent agent = agentFactory.get();
            if (agent instanceof AbstractJdbcAgent jdbcAgent) {
                jdbcAgent.attachConnectionPoolRegistry(poolRegistry);
                if (jdbcAgent.usesConnectionPool()) ensureMaintenanceStarted();
            }
            session = new Session(new JsonRpcServer(agent));
        }
        Session existing = sessions.putIfAbsent(sessionId, session);
        if (existing != null) {
            throw new IllegalStateException("Agent session already exists: " + sessionId);
        }
        try {
            return session.connect(params);
        } catch (Exception error) {
            sessions.remove(sessionId, session);
            session.quarantineAndClose(cleanup);
            throw error;
        }
    }

    private Object closeSession(String sessionId) {
        Session session = sessions.remove(sessionId);
        if (session != null) {
            boolean replaceRuntime = session.quarantineAndClose(cleanup);
            if (replaceRuntime) {
                throw AgentRpcError.resource(
                    "close",
                    new IllegalStateException("JDBC quarantine operation limit reached")
                );
            }
        }
        return Collections.singletonMap("ok", true);
    }

    private Object testSession(JsonObject params) throws Exception {
        Session session = new Session(sessionHandlerFactory.get());
        try {
            return session.connect(params);
        } finally {
            session.close();
        }
    }

    private Object customHandshake() {
        SessionRpcHandler handler = sessionHandlerFactory.get();
        try {
            return handler.handshake();
        } finally {
            handler.close();
        }
    }

    private Session session(String sessionId) {
        Session session = sessions.get(sessionId);
        if (session == null) {
            throw new IllegalStateException("Agent session not found: " + sessionId);
        }
        return session;
    }

    private void closeAllSessions() {
        for (String sessionId : sessions.keySet()) {
            try {
                closeSession(sessionId);
            } catch (AgentRpcError ignored) {
                // Sessions are already detached; process shutdown remains the final cleanup boundary.
            }
        }
    }

    void runMaintenance() {
        for (Session session : sessions.values()) {
            try {
                session.expireIdleResources();
            } catch (Exception ignored) {
            }
        }
        poolRegistry.retireUnusedPools();
    }

    void runMaintenance(long nowMillis, long idleTimeoutMillis) {
        for (Session session : sessions.values()) {
            try {
                session.expireIdleResources(nowMillis, idleTimeoutMillis);
            } catch (Exception ignored) {
            }
        }
        poolRegistry.retireUnusedPools();
    }

    private void ensureMaintenanceStarted() {
        synchronized (maintenanceLock) {
            if (maintenance != null || closed.get()) {
                return;
            }
            maintenance = Executors.newSingleThreadScheduledExecutor(daemonThreadFactory("dbx-jdbc-maintenance"));
            maintenance.scheduleWithFixedDelay(
                this::runMaintenanceSafely,
                MAINTENANCE_INTERVAL_MILLIS,
                MAINTENANCE_INTERVAL_MILLIS,
                TimeUnit.MILLISECONDS
            );
        }
    }

    private void runMaintenanceSafely() {
        try {
            runMaintenance();
        } catch (Throwable ignored) {
        }
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        synchronized (maintenanceLock) {
            if (maintenance != null) {
                maintenance.shutdownNow();
            }
        }
        closeAllSessions();
        requests.shutdownNow();
        cleanup.shutdown();
        try {
            if (!cleanup.awaitTermination(2, TimeUnit.SECONDS)) {
                cleanup.shutdownNow();
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            cleanup.shutdownNow();
        }
        poolRegistry.close();
    }

    private static ThreadFactory daemonThreadFactory(String name) {
        return runnable -> {
            Thread thread = new Thread(runnable, name);
            thread.setDaemon(true);
            return thread;
        };
    }

    private static ExecutorService boundedExecutor(int maximumThreads, String threadName) {
        return new ThreadPoolExecutor(
            0,
            maximumThreads,
            60L,
            TimeUnit.SECONDS,
            new SynchronousQueue<>(),
            daemonThreadFactory(threadName),
            new ThreadPoolExecutor.AbortPolicy()
        );
    }

    private static JsonObject errorResponse(JsonElement id, Throwable error) {
        JsonObject response = new JsonObject();
        response.addProperty("jsonrpc", "2.0");
        response.add("id", id);
        response.add("error", AgentRpcError.toJson(error, "request", null));
        return response;
    }

    private static String stringOrNull(JsonObject params, String key) {
        return params.has(key) && !params.get(key).isJsonNull() ? params.get(key).getAsString() : null;
    }

    static final class RuntimeLimits {
        private final int maximumRequestThreads;
        private final int maximumCleanupThreads;

        RuntimeLimits(int maximumRequestThreads, int maximumCleanupThreads) {
            if (maximumRequestThreads <= 0 || maximumCleanupThreads <= 0) {
                throw new IllegalArgumentException("Agent runtime thread limits must be positive");
            }
            this.maximumRequestThreads = maximumRequestThreads;
            this.maximumCleanupThreads = maximumCleanupThreads;
        }

        private static RuntimeLimits defaults() {
            return new RuntimeLimits(MAX_REQUEST_THREADS, MAX_CLEANUP_THREADS);
        }
    }

    private static String requiredSessionId(JsonObject params) {
        if (!params.has("agentSessionId") || params.get("agentSessionId").getAsString().trim().isEmpty()) {
            throw new IllegalArgumentException("agentSessionId is required");
        }
        return params.get("agentSessionId").getAsString();
    }

    private void writeResponse(JsonObject response) {
        synchronized (outputLock) {
            protocolOutput.println(gson.toJson(response));
            protocolOutput.flush();
        }
    }

    private static final class Session {
        private final JsonRpcServer server;
        private final SessionRpcHandler handler;
        private final ReentrantLock lock = new ReentrantLock();
        private final AtomicReference<State> state = new AtomicReference<>(State.ACTIVE);
        private final Map<String, JdbcExecutor.NativeOperation> routines = new ConcurrentHashMap<>();
        private final AtomicBoolean cleanupScheduled = new AtomicBoolean();

        private Session(JsonRpcServer server) {
            this.server = server;
            this.handler = null;
        }

        private Session(SessionRpcHandler handler) {
            this.server = null;
            this.handler = handler;
        }

        private Runnable acceptRoutine(String id) {
            requireActive();
            if (server == null) throw new IllegalArgumentException("Ordinary routines require a JDBC logical session");
            JdbcExecutor.NativeOperation operation = server.acceptRoutine();
            if (routines.putIfAbsent(id, operation) != null) {
                operation.close();
                throw new IllegalArgumentException("Routine execution identity is already active");
            }
            return () -> {
                routines.remove(id, operation);
                operation.close();
            };
        }

        private boolean cancelRoutine(String id) throws SQLException {
            JdbcExecutor.NativeOperation operation = routines.get(id);
            if (operation == null) return false;
            operation.cancelRoutine();
            return true;
        }

        private Object handle(String method, JsonObject params) throws Exception {
            requireActive();
            // Debug sessions use their own physical connections and short operation
            // guard. Let that guard reject busy controls rather than queueing them
            // behind CONTINUE (including a duplicate start behind its first call).
            if (handler == null && AgentProtocol.PL_DEBUG_SESSION_METHODS.contains(method)) {
                return server.dispatchForRuntime(method, params);
            }
            lock.lock();
            try {
                requireActive();
                if (AgentProtocol.METHOD_PL_ROUTINE_EXECUTE.equals(method)) {
                    JdbcExecutor.NativeOperation operation = routines.get(requiredRoutineId(params));
                    if (operation == null) throw new IllegalArgumentException("Routine execution identity was not accepted");
                    return server.runRoutine(params, operation);
                }
                return handler == null ? server.dispatchForRuntime(method, params) : handler.handle(method, params);
            } finally {
                lock.unlock();
            }
        }

        private Object connect(JsonObject params) throws Exception {
            requireActive();
            lock.lock();
            try {
                requireActive();
                return handler == null
                    ? server.dispatchForRuntime(AgentProtocol.METHOD_CONNECT, params)
                    : handler.connect(params);
            } finally {
                lock.unlock();
            }
        }

        private boolean quarantineAndClose(ExecutorService cleanup) {
            state.compareAndSet(State.ACTIVE, State.QUARANTINED);
            // Release native requests before cleanup waits for their session lock.
            cancel();
            boolean replaceRuntime = server != null && server.quarantine();
            if (!cleanupScheduled.compareAndSet(false, true)) {
                return replaceRuntime;
            }
            try {
                cleanup.execute(this::closeWhenIdle);
            } catch (RejectedExecutionException error) {
                throw AgentRpcError.resource("close", error);
            }
            return replaceRuntime;
        }

        private void closeWhenIdle() {
            close();
        }

        private void close() {
            state.compareAndSet(State.ACTIVE, State.QUARANTINED);
            lock.lock();
            try {
                if (state.get() == State.CLOSED) {
                    return;
                }
                if (handler != null) {
                    handler.close();
                } else {
                    server.dispatchForRuntime(AgentProtocol.METHOD_DISCONNECT, new JsonObject());
                }
            } catch (Exception ignored) {
            } finally {
                state.set(State.CLOSED);
                lock.unlock();
            }
        }

        private void cancel() {
            if (handler == null) {
                server.cancelActiveStatements();
            } else {
                handler.cancel();
            }
        }

        private void expireIdleResources() {
            if (state.get() != State.ACTIVE || handler != null) {
                return;
            }
            if (!lock.tryLock()) {
                return;
            }
            try {
                server.expireIdleResources();
            } finally {
                lock.unlock();
            }
        }

        private void expireIdleResources(long nowMillis, long idleTimeoutMillis) {
            if (state.get() != State.ACTIVE || handler != null) {
                return;
            }
            if (!lock.tryLock()) {
                return;
            }
            try {
                server.expireIdleResources(nowMillis, idleTimeoutMillis);
            } finally {
                lock.unlock();
            }
        }

        private void requireActive() {
            if (state.get() != State.ACTIVE) {
                throw new IllegalStateException("Agent session is quarantined");
            }
        }

        private enum State {
            ACTIVE,
            QUARANTINED,
            CLOSED
        }
    }
}

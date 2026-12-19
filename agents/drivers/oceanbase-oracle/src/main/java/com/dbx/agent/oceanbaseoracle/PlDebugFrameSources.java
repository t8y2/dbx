package com.dbx.agent.oceanbaseoracle;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/** Source evidence for the current stop; registrations retain only their own immutable snapshot. */
final class PlDebugFrameSources {
    record Snapshot(PlDebugSource.Reference reference, PlDebugSource.Version source,
                    PlDebugSource.Version specification, boolean root, String program) {}
    record Observation(Snapshot snapshot, String state) {}
    record Root(PlDebugSource.Version source, PlDebugSource.Version specification, boolean current) {}

    static final class Budget {
        final long deadline = System.nanoTime() + PlDebugNative.CALL_TIMEOUT_SECONDS * 1_000_000_000L;
        long bytes = 1_048_576;
        int lines = 8192;

        PlDebugSource.Version load(Connection connection, String owner, String name, String type, String id) throws SQLException {
            PlDebugSource.Version version = PlDebugSource.load(connection, owner, name, type, id, deadline, bytes, lines);
            bytes -= version.text().getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
            lines -= version.lines().size();
            return version;
        }
    }

    private long stop = -1;
    private final Map<Integer, Observation> frames = new LinkedHashMap<>();

    Observation observe(Connection connection, PlDebugNative.Frame frame, long revision, String debugId,
                        Root root, Budget budget) throws SQLException {
        if (revision != stop) {
            stop = revision;
            frames.clear();
        }
        Observation previous = frames.get(frame.nativeFrameId());
        if (previous != null && !"resolved".equals(previous.state())) return previous;
        if (!"native".equals(frame.identityState()) || frame.owner() == null || frame.program() == null
            || frame.nativeFrameId() <= 0 || frame.line() == null || frame.line() <= 0) return new Observation(null, "unavailable");
        boolean rootUnit = root != null && PlDebugSource.containsFrame(root.source(), frame);
        if (rootUnit && !root.current()) return stale(frame, previous);
        PlDebugSource.Version source;
        PlDebugSource.Version specification = null;
        try {
            if (rootUnit) {
                source = root.source();
                specification = root.specification();
            } else {
                source = loadFrame(connection, frame, budget);
                if (source != null && "PACKAGE BODY".equals(source.objectType())) {
                    specification = budget.load(connection, source.owner(), source.name(), "PACKAGE", null);
                    if (!valid(specification)) source = null;
                }
            }
        } catch (SQLException error) {
            if (previous != null) stale(frame, previous);
            throw error;
        }
        if (!valid(source)) return stale(frame, previous);
        if (previous != null && (!previous.snapshot().source().equals(source)
            || !Objects.equals(previous.snapshot().specification(), specification)
            || !Objects.equals(previous.snapshot().program(), frame.program())
            || !PlDebugSource.containsFrame(previous.snapshot().source(), frame))) return stale(frame, previous);
        String id = debugId + (rootUnit ? ":target" : ":source:" + source.objectId() + ":" + frame.namespace());
        PlDebugSource.Reference reference = PlDebugSource.frameReference(source, frame, id, revision);
        if (reference == null) return stale(frame, previous);
        Observation result = previous == null
            ? new Observation(new Snapshot(reference, source, specification, rootUnit, frame.program()), "resolved") : previous;
        frames.put(frame.nativeFrameId(), result);
        return result;
    }

    private Observation stale(PlDebugNative.Frame frame, Observation previous) {
        Observation result = new Observation(previous == null ? null : previous.snapshot(), previous == null ? "unavailable" : "stale");
        if (previous != null) frames.put(frame.nativeFrameId(), result);
        return result;
    }

    static boolean unchanged(Connection connection, Snapshot snapshot, Budget budget) throws SQLException {
        PlDebugSource.Version source = snapshot.source();
        if (!source.equals(budget.load(connection, source.owner(), source.name(), source.objectType(), source.objectId()))) return false;
        PlDebugSource.Version spec = snapshot.specification();
        return spec == null || spec.equals(budget.load(connection, spec.owner(), spec.name(), spec.objectType(), spec.objectId()));
    }

    private static boolean valid(PlDebugSource.Version source) {
        return source != null && "candidate".equals(source.state()) && "VALID".equals(source.status())
            && source.objectId() != null && !source.objectId().isEmpty();
    }

    static Snapshot forBreakpoint(Connection connection, com.dbx.agent.PlDebugBreakpointMutation.Source expected,
                                  String id, long stopRevision, Budget budget) throws SQLException {
        if (expected == null || expected.owner() == null || expected.owner().isEmpty()
            || expected.name() == null || expected.name().isEmpty() || expected.objectId() == null
            || expected.source() == null || expected.objectType() == null || expected.namespace() == null) throw new SQLException("Incomplete logical breakpoint source");
        boolean packaged = "PACKAGE BODY".equals(expected.objectType());
        int namespace = packaged ? 2 : 1;
        if ((!packaged && !java.util.Set.of("PROCEDURE", "FUNCTION").contains(expected.objectType()))
            || expected.namespace() != namespace) throw new SQLException("Unsupported logical breakpoint source kind");
        String program = expected.program() == null ? expected.name() : expected.program();
        if (packaged ? !program.matches(java.util.regex.Pattern.quote(expected.name()) + "\\.(?:[A-Z][A-Z0-9_$#]*|__init__)")
                     : !program.equals(expected.name())) throw new SQLException("The logical breakpoint program does not match its source");
        PlDebugSource.Version source = budget.load(connection, expected.owner(), expected.name(), expected.objectType(), expected.objectId());
        if (!valid(source) || !expected.objectId().equals(source.objectId()) || !expected.source().equals(source.text())) throw new SQLException("The logical breakpoint source changed; confirm its location again");
        PlDebugSource.Version specification = packaged ? budget.load(connection, source.owner(), source.name(), "PACKAGE", null) : null;
        if (packaged && !valid(specification)) throw new SQLException("The package specification is unavailable");
        // This is dictionary evidence for a named program, not a synthetic stack frame.
        PlDebugSource.Reference reference = new PlDebugSource.Reference(id, 1, stopRevision, 0,
            "all_source", "dictionary", "dictionary", source.objectType(), source.text(), 0,
            source.owner(), source.name(), source.objectId(), namespace);
        return new Snapshot(reference, source, specification, false, program);
    }

    private static PlDebugSource.Version loadFrame(Connection connection, PlDebugNative.Frame frame, Budget budget) throws SQLException {
        String name = frame.program();
        String types;
        if (Integer.valueOf(1).equals(frame.namespace())) types = "'PROCEDURE','FUNCTION'";
        else if (Integer.valueOf(2).equals(frame.namespace()) && name.matches("[A-Z][A-Z0-9_$#]*\\.(?:[A-Z][A-Z0-9_$#]*|__init__)")) {
            name = name.substring(0, name.indexOf('.'));
            types = "'PACKAGE BODY'";
        } else return null;
        String id = null, type = null;
        String sql = "SELECT OBJECT_ID, OBJECT_TYPE, STATUS FROM SYS.ALL_OBJECTS WHERE OWNER = ? AND OBJECT_NAME = ? AND OBJECT_TYPE IN (" + types + ")";
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            long remaining = budget.deadline - System.nanoTime();
            if (remaining <= 0) throw new PlDebugSource.ReadDeadline();
            statement.setQueryTimeout((int) Math.min(PlDebugNative.CALL_TIMEOUT_SECONDS, 1 + (remaining - 1) / 1_000_000_000L));
            statement.setString(1, frame.owner());
            statement.setString(2, name);
            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) return null;
                id = rows.getString(1);
                type = rows.getString(2);
                String status = rows.getString(3);
                if (rows.next() || !"VALID".equals(status) || id == null || id.isEmpty()) return null;
            }
        }
        return budget.load(connection, frame.owner(), name, type, id);
    }
}

package com.dbx.agent.oceanbaseoracle;

import org.junit.jupiter.api.Test;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import static com.dbx.agent.oceanbaseoracle.PlDebugTestJdbc.proxy;
import static org.junit.jupiter.api.Assertions.*;

class PlDebugFrameSourcesTest {
    @Test
    void preparesNamedBreakpointEvidenceWithoutInventingAFrame() throws Exception {
        Fixture jdbc = new Fixture();
        var expected = new com.dbx.agent.PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "900", "PROCEDURE", jdbc.text, 1, "CALLEE");
        var snapshot = PlDebugFrameSources.forBreakpoint(jdbc.connection(), expected, "new-session:logical:op", 7, new PlDebugFrameSources.Budget());
        assertEquals("dictionary", snapshot.reference().identityState());
        assertEquals(0, snapshot.reference().nativeFrameId());
        assertEquals("new-session:logical:op", snapshot.reference().id());
        assertEquals(7, snapshot.reference().stopRevision());
        assertEquals("CALLEE", snapshot.program());
        jdbc.text += "-- changed";
        assertThrows(SQLException.class, () -> PlDebugFrameSources.forBreakpoint(jdbc.connection(), expected, "new", 7, new PlDebugFrameSources.Budget()));
    }

    @Test
    void rejectsNamedBreakpointIdentityAndNamespaceMismatch() {
        Fixture jdbc = new Fixture();
        for (var expected : List.of(
            new com.dbx.agent.PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "foreign", "PROCEDURE", jdbc.text, 1, "CALLEE"),
            new com.dbx.agent.PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "900", "PROCEDURE", jdbc.text, 2, "CALLEE"),
            new com.dbx.agent.PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "900", "PROCEDURE", jdbc.text, 1, "ANOTHER"))) {
            assertThrows(SQLException.class, () -> PlDebugFrameSources.forBreakpoint(jdbc.connection(), expected, "new", 7, new PlDebugFrameSources.Budget()));
        }
    }

    private static PlDebugNative.Frame frame(String owner, String name, int namespace) {
        return new PlDebugNative.Frame(0, 3, name, owner, namespace, 2, "untrusted display", "native", "unavailable");
    }

    @Test
    void resolvesAnExactForeignOwnerWithoutGuessingFromDisplayText() throws Exception {
        Fixture jdbc = new Fixture();
        var observed = new PlDebugFrameSources().observe(jdbc.connection(), frame("OTHER", "CALLEE", 1), 7, "session", null, new PlDebugFrameSources.Budget());
        assertEquals("resolved", observed.state());
        assertEquals("OTHER", observed.snapshot().reference().owner());
        assertEquals("CALLEE", observed.snapshot().reference().name());
        assertEquals(3, observed.snapshot().reference().nativeFrameId());
        assertEquals(7, observed.snapshot().reference().stopRevision());
        assertEquals(List.of("OTHER", "CALLEE"), jdbc.binds.getFirst());
        assertFalse(observed.snapshot().root());
    }

    @Test
    void freezesThePublishedBodyAndMakesSameStopChangesPermanentlyStale() throws Exception {
        Fixture jdbc = new Fixture();
        PlDebugFrameSources sources = new PlDebugFrameSources();
        var frame = frame("OTHER", "CALLEE", 1);
        var before = sources.observe(jdbc.connection(), frame, 7, "s", null, new PlDebugFrameSources.Budget());
        jdbc.text = "PROCEDURE CALLEE AS\nBEGIN NULL; NULL; END;\n";
        var changed = sources.observe(jdbc.connection(), frame, 7, "s", null, new PlDebugFrameSources.Budget());
        assertEquals("stale", changed.state());
        assertSame(before.snapshot(), changed.snapshot());
        assertEquals("PROCEDURE CALLEE AS\nBEGIN NULL; END;\n", changed.snapshot().reference().source());
        assertFalse(PlDebugFrameSources.unchanged(jdbc.connection(), before.snapshot(), new PlDebugFrameSources.Budget()));
        var next = sources.observe(jdbc.connection(), frame, 8, "s", null, new PlDebugFrameSources.Budget());
        assertEquals("resolved", next.state());
        assertEquals(before.snapshot().reference().id(), next.snapshot().reference().id());
        assertEquals(8, next.snapshot().reference().stopRevision());
        assertEquals(jdbc.text, next.snapshot().reference().source());
    }

    @Test
    void rejectsAmbiguousInvalidMissingAndIncompleteObjects() throws Exception {
        for (String fault : List.of("ambiguous", "invalid", "missing", "source-invalid", "gap")) {
            Fixture jdbc = new Fixture();
            if (fault.equals("ambiguous")) jdbc.objects = List.of(List.of("900", "PROCEDURE", "VALID"), List.of("901", "FUNCTION", "VALID"));
            if (fault.equals("invalid")) jdbc.objects = List.of(List.of("900", "PROCEDURE", "INVALID"));
            if (fault.equals("missing")) jdbc.objects = List.of();
            if (fault.equals("source-invalid")) jdbc.sourceStatus = "INVALID";
            if (fault.equals("gap")) jdbc.firstLine = 2;
            PlDebugFrameSources sources = new PlDebugFrameSources();
            if (fault.equals("gap")) assertThrows(SQLException.class, () -> sources.observe(jdbc.connection(), frame("OTHER", "CALLEE", 1), 1, "s", null, new PlDebugFrameSources.Budget()));
            else assertNull(sources.observe(jdbc.connection(), frame("OTHER", "CALLEE", 1), 1, "s", null, new PlDebugFrameSources.Budget()).snapshot(), fault);
        }
    }

    @Test
    void partialNativeIdentityAndUnsupportedNamespaceNeverReadTheDictionary() throws Exception {
        Fixture jdbc = new Fixture();
        var partial = new PlDebugNative.Frame(0, 3, "CALLEE", "OTHER", 1, 2, "SCOTT.CALLEE", "partial", "unavailable");
        PlDebugFrameSources sources = new PlDebugFrameSources();
        assertNull(sources.observe(jdbc.connection(), partial, 1, "s", null, new PlDebugFrameSources.Budget()).snapshot());
        assertNull(sources.observe(jdbc.connection(), frame("OTHER", "CALLEE", 9), 1, "s", null, new PlDebugFrameSources.Budget()).snapshot());
        assertEquals(0, jdbc.queries);
    }

    @Test
    void anotherRootPackageMemberUsesTheFrozenContainerAndCannotBypassRootVerification() throws Exception {
        Fixture jdbc = new Fixture();
        var body = new PlDebugSource.Version("SCOTT", "P_TEST", "PACKAGE BODY", "123", "VALID", "old", "candidate", List.of(new PlDebugSource.Line(1, "PACKAGE BODY P_TEST IS\n"), new PlDebugSource.Line(2, "BEGIN NULL; END;\n")));
        var frame = frame("SCOTT", "P_TEST.OTHER", 2);
        PlDebugFrameSources sources = new PlDebugFrameSources();
        var observed = sources.observe(jdbc.connection(), frame, 1, "s", new PlDebugFrameSources.Root(body, null, true), new PlDebugFrameSources.Budget());
        assertEquals("resolved", observed.state());
        assertTrue(observed.snapshot().root());
        assertSame(body, observed.snapshot().source());
        assertEquals("P_TEST", observed.snapshot().reference().name());
        assertEquals("stale", sources.observe(jdbc.connection(), frame, 1, "s", new PlDebugFrameSources.Root(body, null, false), new PlDebugFrameSources.Budget()).state());
        assertEquals(0, jdbc.queries, "must not reload a changed root as an external callee");
    }

    @Test
    void packageCalleeKeepsItsOwnBodyAndSpecificationVersion() throws Exception {
        Fixture jdbc = new Fixture();
        jdbc.objects = List.of(List.of("900", "PACKAGE BODY", "VALID"));
        jdbc.text = "PACKAGE BODY P_OTHER IS\nBEGIN NULL; END;\n";
        var snapshot = new PlDebugFrameSources().observe(jdbc.connection(), frame("OTHER", "P_OTHER.RUN", 2), 1, "s", null, new PlDebugFrameSources.Budget()).snapshot();
        assertNotNull(snapshot);
        assertEquals("PACKAGE BODY", snapshot.reference().objectType());
        assertEquals("P_OTHER", snapshot.reference().name());
        assertNotNull(snapshot.specification());
        assertTrue(PlDebugFrameSources.unchanged(jdbc.connection(), snapshot, new PlDebugFrameSources.Budget()));
        jdbc.specification += "-- changed without DDL time\n";
        assertFalse(PlDebugFrameSources.unchanged(jdbc.connection(), snapshot, new PlDebugFrameSources.Budget()));
    }

    @Test
    void namedPackageBreakpointUsesMemberProgramAndIndependentSpecification() throws Exception {
        Fixture jdbc = new Fixture();
        jdbc.text = "PACKAGE BODY P_OTHER IS\nBEGIN NULL; END;\n";
        var expected = new com.dbx.agent.PlDebugBreakpointMutation.Source("OTHER", "P_OTHER", "900", "PACKAGE BODY", jdbc.text, 2, "P_OTHER.RUN");
        var snapshot = PlDebugFrameSources.forBreakpoint(jdbc.connection(), expected, "new-package", 7, new PlDebugFrameSources.Budget());
        assertEquals("P_OTHER.RUN", snapshot.program());
        assertEquals("P_OTHER", snapshot.reference().name());
        assertEquals("901", snapshot.specification().objectId());
        assertEquals("900", snapshot.source().objectId());
        jdbc.specification += "-- changed\n";
        assertFalse(PlDebugFrameSources.unchanged(jdbc.connection(), snapshot, new PlDebugFrameSources.Budget()));
    }

    static final class Fixture {
        List<List<Object>> objects = List.of(List.of("900", "PROCEDURE", "VALID"));
        String text = "PROCEDURE CALLEE AS\nBEGIN NULL; END;\n";
        String specification = "PACKAGE P_OTHER AS\nPROCEDURE RUN; END;\n";
        String sourceStatus = "VALID";
        int firstLine = 1;
        int queries;
        SQLException failure;
        final List<List<String>> binds = new ArrayList<>();

        Connection connection() {
            return proxy(Connection.class, (method, args) -> {
                if (!method.getName().equals("prepareStatement")) return null;
                String sql = (String) args[0];
                Map<Integer, String> values = new LinkedHashMap<>();
                return proxy(PreparedStatement.class, (call, params) -> {
                    if (call.getName().equals("setString")) values.put((int) params[0], (String) params[1]);
                    if (!call.getName().equals("executeQuery")) return null;
                    if (failure != null) throw failure;
                    queries++;
                    binds.add(new ArrayList<>(values.values()));
                    if (sql.contains("OBJECT_TYPE IN")) return rows(objects);
                    boolean spec = "PACKAGE".equals(values.get(3));
                    return rows(List.of(List.of(spec ? "901" : "900", sourceStatus, "same", firstLine, spec ? specification : text)));
                });
            });
        }
    }

    static ResultSet rows(List<List<Object>> data) {
        int[] position = {-1};
        boolean[] wasNull = {false};
        return proxy(ResultSet.class, (method, args) -> {
            if (method.getName().equals("next")) return ++position[0] < data.size();
            if (method.getName().equals("wasNull")) return wasNull[0];
            if (method.getName().equals("getString") || method.getName().equals("getInt")) {
                Object value = data.get(position[0]).get((int) args[0] - 1);
                wasNull[0] = value == null;
                return method.getName().equals("getInt") ? value == null ? 0 : ((Number) value).intValue() : value == null ? null : value.toString();
            }
            return null;
        });
    }
}

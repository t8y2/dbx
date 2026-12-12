package com.dbx.agent.oceanbaseoracle;

import com.dbx.agent.PlDebugBreakpointMutation;
import com.dbx.agent.PlDebugStartRequest;
import org.junit.jupiter.api.Test;
import java.util.List;
import java.util.Map;
import static org.junit.jupiter.api.Assertions.*;

class PlDebugFrameLifecycleTest {
    @Test
    void registersACalleeBeforeEnteringItsFrameAndRetainsSourceChecks() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            var expected = new PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "900", "PROCEDURE", jdbc.calleeMetadata.text, 1, "CALLEE");
            long stop = ((Number) session.snapshot().get("stopRevision")).longValue();
            int sets = jdbc.base.nativeBreakpoints.sets;
            var created = session.mutateBreakpoint("set_breakpoints",
                new PlDebugBreakpointMutation("restore-callee", null, null, stop, null, 5, null, null, false, null, expected), () -> {});
            assertEquals(true, created.get("ok"));
            assertEquals("pending", created.get("registrationState"));
            assertNull(created.get("breakpointNumber"));
            assertEquals(sets, jdbc.base.nativeBreakpoints.sets, "A disabled callee intent must not arm an unknown native number");
            jdbc.calleeMetadata.text += "-- external change\n";
            int writes = jdbc.base.nativeBreakpoints.writes;
            assertThrows(IllegalStateException.class, () -> session.mutateBreakpoint("set_breakpoint_enabled", existing(session, created, true), () -> {}));
            assertEquals(writes, jdbc.base.nativeBreakpoints.writes);
            assertEquals(true, session.mutateBreakpoint("delete_breakpoints", existing(session, created, null), () -> {}).get("ok"));
            session.close();
        }
    }

    private static PlDebugNamedLifecycleTest.Fixture fixture() {
        var jdbc = new PlDebugNamedLifecycleTest.Fixture();
        jdbc.metadata.bodyText = "PACKAGE BODY P_TEST IS\nBEGIN\n NULL;\nEND;\n";
        jdbc.calleeMetadata = new PlDebugFrameSourcesTest.Fixture();
        jdbc.calleeMetadata.text = "PROCEDURE CALLEE AS\nBEGIN\n NULL;\n NULL;\n NULL;\nEND;\n";
        return jdbc;
    }

    private static PlDebugSource.Reference source(PlDebugSession session, int frame) throws Exception {
        var item = (Map<?, ?>) ((List<?>) session.stack().get("frames")).get(frame);
        assertEquals("resolved", item.get("sourceState"));
        return (PlDebugSource.Reference) item.get("sourceRef");
    }

    private static PlDebugBreakpointMutation create(PlDebugSource.Reference ref, int line) {
        return new PlDebugBreakpointMutation("callee-create", ref.id(), ref.sourceRevision(), ref.stopRevision(), ref.nativeFrameId(), line, null, null, true, null);
    }

    private static PlDebugBreakpointMutation existing(PlDebugSession session, Map<String, Object> created, Boolean enabled) {
        return new PlDebugBreakpointMutation("callee-existing", null, null, ((Number) session.snapshot().get("stopRevision")).longValue(), null, null,
            created.get("breakpointNumber") == null ? null : ((Number) created.get("breakpointNumber")).intValue(), (String) created.get("registrationId"), enabled, null);
    }

    @Test
    void aQueuedCalleeAcquiresItsRealNumberBeforeRulesAndUserMutations() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            int sets = jdbc.base.nativeBreakpoints.sets;
            var expected = new PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "900", "PROCEDURE", jdbc.calleeMetadata.text, 1, "CALLEE");
            var created = session.mutateBreakpoint("set_breakpoints", new PlDebugBreakpointMutation("deferred-callee", null, null,
                session.breakpointStopRevision(), null, 5, null, null, true, null, expected), () -> {});
            assertNull(created.get("breakpointNumber"));
            assertEquals(sets, jdbc.base.nativeBreakpoints.sets);
            jdbc.base.nativeBreakpoints.setResult = 12;
            jdbc.base.nativeBreakpoints.appendUnusedOnRefusal = true;
            jdbc.afterBusinessContinue = () -> {
                jdbc.inCallee = true; jdbc.calleeLine = 5; jdbc.breakpointStop = 7;
                jdbc.base.nativeBreakpoints.activateDeferred(new PlDebugBreakpointInventory.Program("OTHER", "CALLEE", 1, 5), 7);
            };
            assertEquals("paused", session.resume().get("state"));
            var bound = session.listBreakpoints().getFirst();
            assertEquals(created.get("registrationId"), bound.getRegistrationId());
            assertEquals(7, bound.getBreakpointNumber());
            assertNull(bound.getRegistrationState());
            assertEquals(sets + 1, jdbc.base.nativeBreakpoints.sets);
            var selector = new PlDebugBreakpointMutation("deferred-delete", null, null, session.breakpointStopRevision(), null,
                null, 7, bound.getRegistrationId(), null, null);
            assertEquals(true, session.mutateBreakpoint("delete_breakpoints", selector, () -> {}).get("ok"));
            jdbc.breakpointStop = 0;
            session.close();
        }
    }

    @Test
    void runToEndDisablesAQueuedBreakpointWhenItsNumberBecomesKnown() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            deferCallee(session, jdbc, true);
            jdbc.base.nativeBreakpoints.setResult = 12;
            jdbc.base.nativeBreakpoints.appendUnusedOnRefusal = true;
            session.stepIn();
            int sets = jdbc.base.nativeBreakpoints.sets;
            assertEquals("pending", session.listBreakpoints().getFirst().getRegistrationState());
            jdbc.afterBusinessContinue = () -> {
                if (jdbc.businessContinues == 1) {
                    jdbc.inCallee = true; jdbc.calleeLine = 5; jdbc.breakpointStop = 7;
                    jdbc.base.nativeBreakpoints.activateDeferred(new PlDebugBreakpointInventory.Program("OTHER", "CALLEE", 1, 5), 7);
                } else jdbc.breakpointStop = 0;
            };
            assertEquals("ended", session.resumeIgnoreBreakpoints().get("state"));
            assertEquals(sets, jdbc.base.nativeBreakpoints.sets, "Run to end must not re-arm the pending intent");
            var resolved = session.listBreakpoints().getFirst();
            assertEquals(7, resolved.getBreakpointNumber());
            assertEquals(false, resolved.getEnabled());
            session.close();
        }
    }

    @Test
    void aQueuedSourceFailureBeforeRunToEndRestoresKnownDisablesWithoutExecuting() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            deferCallee(session, jdbc, true);
            jdbc.base.nativeBreakpoints.setResult = 12;
            jdbc.base.nativeBreakpoints.appendUnusedOnRefusal = true;
            session.stepIn();
            int writes = jdbc.base.nativeBreakpoints.writes;
            int continues = jdbc.businessContinues;
            jdbc.calleeMetadata.text += "-- external change\n";
            assertThrows(IllegalStateException.class, session::resumeIgnoreBreakpoints);
            assertEquals(continues, jdbc.businessContinues);
            assertEquals(writes + 2, jdbc.base.nativeBreakpoints.writes, "Restore the one confirmed private disable after a proven pre-dispatch failure");
            assertFalse(jdbc.base.nativeBreakpoints.listing().contains("Disabled."));
            assertEquals("paused", session.snapshot().get("state"));
            session.close();
        }
    }

    @Test
    void aResolvedNumberCannotBindAnEventFromAnotherNativeProgram() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            deferCallee(session, jdbc, true);
            jdbc.base.nativeBreakpoints.setResult = 12;
            jdbc.base.nativeBreakpoints.appendUnusedOnRefusal = true;
            jdbc.afterBusinessContinue = () -> {
                jdbc.breakpointStop = 7;
                jdbc.base.nativeBreakpoints.activateDeferred(new PlDebugBreakpointInventory.Program("OTHER", "CALLEE", 1, 5), 7);
            };
            assertThrows(IllegalStateException.class, session::resume);
            assertEquals("unknown", session.snapshot().get("state"));
            assertEquals("unknown", session.snapshot().get("breakpointInventoryState"));
            jdbc.breakpointStop = 0;
            session.close();
        }
    }

    private static Map<String, Object> deferCallee(PlDebugSession session, PlDebugNamedLifecycleTest.Fixture jdbc, boolean enabled) throws Exception {
        var expected = new PlDebugBreakpointMutation.Source("OTHER", "CALLEE", "900", "PROCEDURE", jdbc.calleeMetadata.text, 1, "CALLEE");
        return session.mutateBreakpoint("set_breakpoints", new PlDebugBreakpointMutation("defer-callee", null, null,
            session.breakpointStopRevision(), null, 5, null, null, enabled, null, expected), () -> {});
    }

    @Test
    void aRuleSourceDeadlineKeepsThePauseAndDoesNotAuthorizeAnAutomaticContinue() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            session.stepIn();
            var ref = source(session, 0);
            var created = session.mutateBreakpoint("set_breakpoints", new PlDebugBreakpointMutation("rules", ref.id(), ref.sourceRevision(), ref.stopRevision(), ref.nativeFrameId(), 3, null, null, true, Map.of("ignoreCount", 10)), () -> {});
            jdbc.breakpointStop = ((Number) created.get("breakpointNumber")).intValue();
            jdbc.afterBusinessContinue = () -> { jdbc.calleeLine = 3; jdbc.calleeMetadata.failure = new PlDebugSource.ReadDeadline(); };
            assertThrows(PlDebugSource.ReadDeadline.class, session::resume);
            assertEquals("paused", session.snapshot().get("state"));
            assertEquals(1, jdbc.businessContinues);
            session.close();
        }
    }

    @Test
    void aLocalSourceBudgetDeadlineDoesNotEraseTheConfirmedPauseOrBlockNativeVariables() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            session.stepIn();
            jdbc.calleeMetadata.failure = new PlDebugSource.ReadDeadline();
            var frame = (Map<?, ?>) ((List<?>) session.stack().get("frames")).getFirst();
            assertEquals("unavailable", frame.get("sourceState"));
            assertTrue(frame.get("sourceError").toString().contains("deadline"));
            assertEquals("paused", session.snapshot().get("state"));
            assertEquals(true, session.variables(0).get("frameScoped"));
            assertEquals(3, jdbc.variableFrame);
            session.close();
        }
    }

    @Test
    void namedCalleeAndCallerResolveAndUseTheCalleeLineRange() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            session.stepIn();
            var callee = source(session, 0);
            var caller = source(session, 1);
            assertEquals("OTHER", callee.owner());
            assertEquals("CALLEE", callee.name());
            assertEquals("P_TEST", caller.name());
            var created = session.mutateBreakpoint("set_breakpoints", create(callee, 5), () -> {});
            assertEquals(true, created.get("ok"));
            assertEquals(new PlDebugBreakpointInventory.Program("OTHER", "CALLEE", 1, 5), jdbc.base.nativeBreakpoints.lastSet);
            session.close();
        }
    }

    @Test
    void aRegistrationKeepsItsOwnVersionAcrossStopsAndStillAllowsCleanup() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            session.stepIn();
            var callee = source(session, 0);
            var created = session.mutateBreakpoint("set_breakpoints", create(callee, 5), () -> {});
            session.mutateBreakpoint("set_breakpoint_enabled", existing(session, created, false), () -> {});
            session.stepOver();
            jdbc.calleeMetadata.text += "-- changed without DDL time\n";
            int writes = jdbc.base.nativeBreakpoints.writes;
            var frame = (Map<?, ?>) ((List<?>) session.stack().get("frames")).getFirst();
            assertEquals("stale", frame.get("sourceState"));
            assertFalse(frame.containsKey("sourceRef"));
            assertThrows(IllegalArgumentException.class, () -> session.mutateBreakpoint("set_breakpoints",
                new PlDebugBreakpointMutation("stale-create", callee.id(), 1L,
                    ((Number) session.snapshot().get("stopRevision")).longValue(), callee.nativeFrameId(), 5, null, null, true, null), () -> {}));
            assertThrows(IllegalStateException.class, () -> session.mutateBreakpoint("set_breakpoint_enabled", existing(session, created, true), () -> {}));
            assertEquals(writes, jdbc.base.nativeBreakpoints.writes);
            assertEquals(true, session.mutateBreakpoint("delete_breakpoints", existing(session, created, null), () -> {}).get("ok"));
            session.close();
        }
    }

    @Test
    void restorationChecksEveryRegisteredSourceBeforeEnablingAnyBreakpoint() throws Exception {
        try (var jdbc = fixture()) {
            var session = jdbc.start();
            session.stepIn();
            session.mutateBreakpoint("set_breakpoints", create(source(session, 1), 3), () -> {});
            session.mutateBreakpoint("set_breakpoints", create(source(session, 0), 5), () -> {});
            jdbc.breakpointStop = 777;
            jdbc.afterBusinessContinue = () -> jdbc.calleeMetadata.text += "-- changed during continuation\n";
            int writes = jdbc.base.nativeBreakpoints.writes;
            int armed = jdbc.base.nativeBreakpoints.records.size();
            assertFalse(jdbc.base.nativeBreakpoints.listing().contains("Disabled."));
            assertThrows(IllegalStateException.class, session::resumeIgnoreBreakpoints);
            assertEquals(1, jdbc.businessContinues);
            assertEquals(writes + armed, jdbc.base.nativeBreakpoints.writes, "only confirmed disables, no early restoration");
            assertTrue(session.listBreakpoints().stream().filter(point -> Boolean.TRUE.equals(point.getOwned())).noneMatch(point -> Boolean.TRUE.equals(point.getEnabled())));
            assertEquals("paused", session.snapshot().get("state"));
            session.close();
        }
    }

    @Test
    void anAnonymousRootCanCreateACalleeBreakpointWithoutClaimingTheCalleeIsItsWrapper() throws Exception {
        try (var jdbc = fixture()) {
            jdbc.anonymous = true;
            var request = new PlDebugStartRequest();
            request.setObjectType("ANONYMOUS");
            request.setSource("BEGIN OTHER.CALLEE; END;");
            var session = PlDebugSession.start(jdbc.connection(true), jdbc.connection(false), request, jdbc.base.targetWorker, 600000);
            session.stepIn();
            var callee = source(session, 0);
            assertEquals("PROCEDURE", callee.objectType());
            assertEquals(0, callee.lineOffset());
            var created = session.mutateBreakpoint("set_breakpoints", create(callee, 5), () -> {});
            assertEquals(true, created.get("ok"));
            assertEquals(new PlDebugBreakpointInventory.Program("OTHER", "CALLEE", 1, 5), jdbc.base.nativeBreakpoints.lastSet);
            session.close();
        }
    }
}

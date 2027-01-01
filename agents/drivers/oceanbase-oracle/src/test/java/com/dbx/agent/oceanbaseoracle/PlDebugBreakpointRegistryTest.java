package com.dbx.agent.oceanbaseoracle;

import org.junit.jupiter.api.Test;
import com.dbx.agent.oceanbaseoracle.PlDebugBreakpointTestJdbc.Server;
import com.dbx.agent.oceanbaseoracle.PlDebugBreakpointTestJdbc.Item;
import java.sql.SQLException;
import static org.junit.jupiter.api.Assertions.*;

class PlDebugBreakpointRegistryTest {
    private static final PlDebugBreakpointInventory.Program PROGRAM = new PlDebugBreakpointInventory.Program("O", "P", 1, 12);
    private static final PlDebugBreakpointRegistry.SourceBinding SOURCE = new PlDebugBreakpointRegistry.SourceBinding("source-one", 1, 3);

    @Test
    void ownsConfirmedCreatesAndDoesNotReplayAnAlreadyRegisteredProgram() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var created = registry.set(PROGRAM, SOURCE, () -> {});
        assertEquals(0, created.result());
        assertTrue(created.nativeMutation());
        assertEquals(1, created.registration().number());
        assertEquals(SOURCE, created.registration().source());
        assertEquals("confirmed", registry.state());
        var duplicate = registry.set(PROGRAM, SOURCE, () -> fail("Duplicate registration must not dispatch"));
        assertEquals(created.registration(), duplicate.registration());
        assertFalse(duplicate.nativeMutation());
        assertEquals(1, server.sets);
        var changedSource = new PlDebugBreakpointRegistry.SourceBinding(SOURCE.id(), 2, SOURCE.line());
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class,
            () -> registry.set(PROGRAM, changedSource, () -> {})).dispatched);
        assertEquals(1, server.sets);
        assertEquals(1, registry.registrations().size());
    }

    @Test
    void deletedNumbersCanBeReusedButOldRegistrationIdsCannotChangeTheNewRecord() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var original = registry.set(PROGRAM, SOURCE, () -> {}).registration();
        assertEquals(original, registry.legacyRegistration(original.number()));
        assertTrue(registry.enabled(original.id(), false, () -> {}).nativeMutation());
        assertFalse(registry.enabled(original.id(), false, () -> fail("Already disabled")).nativeMutation());
        registry.enabled(original.id(), true, () -> {});
        registry.delete(original.id(), () -> {});
        assertTrue(registry.registrations().isEmpty());
        server.nextNumber = original.number();
        var replacement = registry.set(PROGRAM, SOURCE, () -> {}).registration();
        assertEquals(original.number(), replacement.number());
        assertNotEquals(original.id(), replacement.id());
        assertThrows(IllegalArgumentException.class, () -> registry.legacyRegistration(replacement.number()));
        int writes = server.writes;
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.delete(original.id(), () -> {})).dispatched);
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.enabled(original.id(), false, () -> {})).dispatched);
        assertEquals(writes, server.writes);
        assertEquals(replacement, registry.registrations().getFirst());
    }

    @Test
    void observesExternalChangesBeforeWritingAndNeverAdoptsAnUnmanagedInventory() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var original = registry.set(PROGRAM, SOURCE, () -> {}).registration();
        server.records.clear();
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.delete(original.id(), () -> {})).dispatched);
        assertEquals(1, server.writes);
        assertEquals("changed", registry.state());
        assertEquals(original, registry.registrations().getFirst(), "Keep the last confirmed record, not an empty successful list");
        assertThrows(IllegalStateException.class, registry::requireUsable);
        Server foreign = new Server();
        foreign.records.put(99, new Item(PROGRAM, true));
        var unmanaged = new PlDebugBreakpointRegistry(foreign.connection());
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> unmanaged.set(PROGRAM, SOURCE, () -> {})).dispatched);
        assertEquals(0, foreign.writes);
        assertTrue(unmanaged.registrations().isEmpty());
        assertTrue(unmanaged.observed().contains("99."));
    }

    @Test
    void aPostWriteReadFailureOrMissingNumberKeepsAnUnknownSingleDispatch() throws Exception {
        for (boolean missingNumber : new boolean[] {false, true}) {
            Server server = new Server();
            server.failReadAt = missingNumber ? 0 : 2;
            server.missingSetNumber = missingNumber;
            var registry = new PlDebugBreakpointRegistry(server.connection());
            var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.set(PROGRAM, SOURCE, () -> {}));
            assertTrue(failure.dispatched);
            assertEquals("unknown", registry.state());
            assertEquals(1, server.sets);
            assertEquals(1, server.records.size(), "The native create really happened");
            assertTrue(registry.registrations().isEmpty());
            assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.set(PROGRAM, SOURCE, () -> {}));
            assertEquals(1, server.sets, "Unknown never retries the native SET");
        }
    }

    @Test
    void preservesOriginalNativeResultWhenThePostWriteInventoryIsUnexpected() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var created = registry.set(PROGRAM, SOURCE, () -> {}).registration();
        server.ignoreToggle = true;
        var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.enabled(created.id(), false, () -> {}));
        assertTrue(failure.dispatched);
        assertEquals(0, failure.nativeResult);
        assertEquals(created.number(), failure.nativeNumber);
        assertEquals("unknown", registry.state());
        assertEquals(created, registry.registrations().getFirst());
        assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.delete(created.id(), () -> {}));
        assertEquals(2, server.writes);
    }

    @Test
    void distinguishesProvenNativeRefusalAndPredispatchCancellationFromUnknown() throws Exception {
        Server server = new Server();
        server.setResult = 12;
        var registry = new PlDebugBreakpointRegistry(server.connection());
        assertEquals(12, registry.set(PROGRAM, SOURCE, () -> {}).result());
        assertEquals("confirmed", registry.state());
        assertTrue(registry.registrations().isEmpty());
        server.setResult = 0;
        RuntimeException cancelled = new IllegalStateException("Owner cancelled before dispatch");
        var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class,
            () -> registry.set(PROGRAM, SOURCE, () -> { throw cancelled; }));
        assertFalse(failure.dispatched);
        assertSame(cancelled, failure.getCause());
        assertEquals(1, server.sets);
        assertEquals("confirmed", registry.state());
        assertNotNull(registry.set(PROGRAM, SOURCE, () -> {}).registration());
    }

    @Test
    void anUnusedRecordAfterNonzeroSetCannotBeReportedAsAHarmlessRefusal() throws Exception {
        for (int result : new int[] {12, 16}) {
            Server server = new Server();
            var registry = new PlDebugBreakpointRegistry(server.connection());
            var original = registry.setInternal(PROGRAM, () -> {}).registration();
            server.setResult = result;
            server.appendUnusedOnRefusal = true;
            var rejected = new PlDebugBreakpointInventory.Program("O", "CALLEE", 1, 4);
            var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.set(rejected, SOURCE, () -> {}));
            assertTrue(failure.dispatched);
            assertEquals(result, failure.nativeResult);
            assertEquals("unknown", registry.state());
            assertEquals(java.util.List.of(original), registry.registrations());
            int writes = server.writes;
            assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.set(rejected, SOURCE, () -> fail("Unknown must not retry")));
            assertEquals(writes, server.writes);
        }
    }

    @Test
    void aDeferredIntentHasNoNativeNumberUntilItsOriginalQueuedRecordResolves() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        registry.resolveDeferredAfterControl((item, number) -> fail("No deferred source before startup"));
        assertEquals(0, server.reads);
        registry.setInternal(PROGRAM, () -> {});
        var callee = new PlDebugBreakpointInventory.Program("O", "CALLEE", 1, 4);
        var source = new PlDebugBreakpointRegistry.SourceBinding("callee-source", 1, 4);
        var intent = registry.defer("restore-callee", callee, source, true);
        assertNull(intent.number());
        assertEquals("restore-callee", intent.registrationId());
        assertFalse(intent.nativeMutation());
        assertEquals(1, server.sets);
        assertTrue(registry.deferredMutable(intent.deferred()));
        server.setResult = 12; server.appendUnusedOnRefusal = true;
        registry.prepareDeferred(item -> assertEquals(source, item.source()), () -> {});
        assertFalse(registry.deferredMutable(intent.deferred()));
        registry.prepareDeferred(item -> assertEquals(source, item.source()), () -> fail("Do not replay an already queued SET"));
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class,
            () -> registry.set(callee, source, () -> fail("Generic SET must not replay the queued intent"))).dispatched);
        assertEquals(2, server.sets);
        assertEquals("confirmed", registry.state());
        assertFalse(assertThrows(PlDebugBreakpointRegistry.Failure.class,
            () -> registry.changeDeferred(intent.registrationId(), false)).dispatched);
        server.unused = ""; server.records.put(7, new Item(callee, true));
        registry.resolveDeferredAfterControl((item, number) -> { assertEquals(source, item.source()); assertEquals(7, number); });
        assertTrue(registry.deferred().isEmpty());
        var bound = registry.registrations().stream().filter(item -> item.id().equals(intent.registrationId())).findFirst().orElseThrow();
        assertEquals(7, bound.number(), "Use the observed number, not the pending record's position");
        assertEquals(source, bound.source());
        registry.enabled(bound.id(), false, () -> {});
        registry.delete(bound.id(), () -> {});
        assertEquals(1, registry.registrations().size());
    }

    @Test
    void unarmedDeferredEnableAndDeleteAreLocalAndDisabledIntentsAreNotQueued() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var intent = registry.defer("restore-callee", PROGRAM, SOURCE, false);
        registry.prepareDeferred(item -> fail("No source reads needed for disabled, unarmed intent"), () -> fail("Disabled intent must not enter the database"));
        assertEquals(0, server.sets);
        assertTrue(registry.changeDeferred(intent.registrationId(), true).changed());
        assertTrue(registry.changeDeferred(intent.registrationId(), false).changed());
        registry.changeDeferred(intent.registrationId(), null);
        assertTrue(registry.deferred().isEmpty());
        assertEquals(0, server.writes);
    }

    @Test
    void deferredActivationKeepsTheOriginalFactsOnForeignInventoryOrSourceFailure() throws Exception {
        for (boolean sourceChanged : new boolean[] {false, true}) {
            Server server = new Server();
            var registry = new PlDebugBreakpointRegistry(server.connection());
            var intent = registry.defer("restore-callee", PROGRAM, SOURCE, true);
            server.setResult = 12; server.appendUnusedOnRefusal = true;
            registry.prepareDeferred(item -> {}, () -> {});
            if (sourceChanged) { server.unused = ""; server.records.put(7, new Item(PROGRAM, true)); }
            else server.records.put(8, new Item(new PlDebugBreakpointInventory.Program("OTHER", "FOREIGN", 1, 1), true));
            int writes = server.writes;
            assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.resolveDeferredAfterControl((item, number) -> {
                if (sourceChanged) throw new SQLException("Source version changed");
            }));
            assertEquals("unknown", registry.state());
            assertTrue(registry.registrations().isEmpty());
            assertEquals(intent.deferred(), registry.deferred().getFirst());
            assertEquals(writes, server.writes);
        }
    }

    @Test
    void deferredSourceChecksPrecedeEvenANativeSetThatWouldSucceedImmediately() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var intent = registry.defer("restore-callee", PROGRAM, SOURCE, true);
        var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.prepareDeferred(
            item -> { throw new SQLException("Original source changed"); }, () -> fail("No dispatch after source mismatch")));
        assertFalse(failure.dispatched);
        assertEquals(0, server.sets);
        assertTrue(registry.registrations().isEmpty());
        assertEquals(intent.deferred(), registry.deferred().getFirst());
    }

    @Test
    void keepsNonzeroNativeResultsSeparateFromTheConfirmedAbsenceAndUnknownCases() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var created = registry.set(PROGRAM, SOURCE, () -> {}).registration();
        server.mutationResult = 13;
        server.removeOnRefusal = true;
        assertEquals(13, registry.delete(created.id(), () -> {}).result());
        assertEquals("confirmed", registry.state());
        assertTrue(registry.registrations().isEmpty());
        var next = registry.set(PROGRAM, SOURCE, () -> {}).registration();
        server.removeOnRefusal = false;
        var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.delete(next.id(), () -> {}));
        assertEquals(13, failure.nativeResult);
        assertTrue(failure.dispatched);
        assertEquals("unknown", registry.state(), "A missing native id contradicting the retained record is not a confirmed ordinary refusal");
    }

    @Test
    void aPredispatchConnectionLossBlocksControlButANonfatalReadFailureIsNotMisclassified() throws Exception {
        for (String state : new String[] {"08006", "HY001"}) {
            Server server = new Server();
            server.failReadAt = 1;
            server.readFailureState = state;
            var registry = new PlDebugBreakpointRegistry(server.connection());
            var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.set(PROGRAM, SOURCE, () -> {}));
            assertFalse(failure.dispatched);
            assertEquals(0, server.sets);
            if (state.startsWith("08")) {
                assertEquals("unknown", registry.state());
                assertThrows(IllegalStateException.class, registry::requireUsable);
            } else {
                assertEquals("uninitialized", registry.state());
                assertNotNull(registry.set(PROGRAM, SOURCE, () -> {}).registration());
                assertEquals(1, server.sets);
            }
        }
    }


    @Test
    void internalAndUserHoldsShareOneNativeRegistrationWithoutLosingSourceIdentity() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var internal = registry.setInternal(PROGRAM, () -> {}).registration();
        assertTrue(internal.internalHold());
        assertFalse(internal.userHold());
        assertThrows(IllegalArgumentException.class, () -> registry.legacyRegistration(internal.number()));
        assertThrows(PlDebugBreakpointRegistry.Failure.class, () -> registry.set(PROGRAM, null, () -> fail("No SET")));
        var claim = registry.set(PROGRAM, SOURCE, () -> fail("Claim must reuse the confirmed native record"));
        assertTrue(claim.changed());
        assertFalse(claim.nativeMutation());
        assertEquals(internal.id(), claim.registration().id());
        assertEquals(SOURCE, claim.registration().source());
        var released = registry.releaseInternal(internal.id(), () -> fail("User hold keeps native record"));
        assertFalse(released.registration().internalHold());
        assertTrue(released.registration().userHold());
        assertEquals(SOURCE, released.registration().source());
        assertEquals(1, server.writes);
        registry.delete(internal.id(), () -> {});
        assertTrue(registry.registrations().isEmpty());
        assertEquals(2, server.writes);
    }

    @Test
    void deletingUserHoldKeepsPrivateRegistrationUntilItsOwnRelease() throws Exception {
        Server server = new Server();
        var registry = new PlDebugBreakpointRegistry(server.connection());
        var internal = registry.setInternal(PROGRAM, () -> {}).registration();
        registry.set(PROGRAM, SOURCE, () -> fail("No duplicate SET"));
        var deleted = registry.delete(internal.id(), () -> fail("Internal hold keeps native record"));
        assertTrue(deleted.changed());
        assertFalse(deleted.nativeMutation());
        assertFalse(deleted.registration().userHold());
        assertTrue(deleted.registration().internalHold());
        assertNull(deleted.registration().source());
        registry.releaseInternal(internal.id(), () -> {});
        assertTrue(registry.registrations().isEmpty());
        assertEquals(2, server.writes);
    }

    @Test
    void unsafeJdbcSubclassesWithoutSqlStateInvalidatePredispatchInventory() {
        for (SQLException error : java.util.List.of(new java.sql.SQLTimeoutException("timeout"),
            new java.sql.SQLRecoverableException("lost"), new java.sql.SQLTransientConnectionException("lost"),
            new java.sql.SQLNonTransientConnectionException("lost"))) {
            Server server = new Server();
            server.failReadAt = 1;
            server.readFailure = error;
            var registry = new PlDebugBreakpointRegistry(server.connection());
            var failure = assertThrows(PlDebugBreakpointRegistry.Failure.class,
                () -> registry.set(PROGRAM, SOURCE, () -> fail("No native dispatch after inventory loss")));
            assertSame(error, failure.getCause());
            assertFalse(failure.dispatched);
            assertEquals("unknown", registry.state());
            assertThrows(PlDebugBreakpointRegistry.Failure.class, registry::verify);
            assertEquals(1, server.reads, "Unknown inventory must not be refreshed into a guessed usable state");
            assertEquals(0, server.writes);
        }
    }

}

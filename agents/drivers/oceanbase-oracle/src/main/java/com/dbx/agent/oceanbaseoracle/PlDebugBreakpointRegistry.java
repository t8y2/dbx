package com.dbx.agent.oceanbaseoracle;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/** Original-controller writes and their confirmed native registration identities. */
final class PlDebugBreakpointRegistry {
    record SourceBinding(String id, long revision, int line) {}
    record Registration(String id, int number, PlDebugBreakpointInventory.Program program, SourceBinding source,
                        boolean internalHold, boolean userHold) {}
    record Deferred(String id, PlDebugBreakpointInventory.Program program, SourceBinding source,
                    boolean enabled, Integer failure) {}
    record Mutation(Registration registration, Deferred deferred, int result, boolean nativeMutation, boolean changed) {
        Mutation(Registration registration, int result, boolean nativeMutation, boolean changed) {
            this(registration, null, result, nativeMutation, changed);
        }
        Mutation(Registration registration, int result, boolean nativeMutation) {
            this(registration, null, result, nativeMutation, nativeMutation);
        }
        String registrationId() { return registration != null ? registration.id() : deferred == null ? null : deferred.id(); }
        Integer number() { return registration == null ? null : registration.number(); }
    }

    @FunctionalInterface
    interface DeferredSourceCheck { void check(Deferred breakpoint) throws Exception; }
    @FunctionalInterface
    interface DeferredActivationCheck { void check(Deferred breakpoint, int number) throws Exception; }

    static final class Failure extends Exception {
        final boolean dispatched;
        final Integer nativeResult;
        final Integer nativeNumber;

        Failure(Throwable cause, boolean dispatched, Integer nativeResult, Integer nativeNumber) {
            super(cause.getMessage(), cause);
            this.dispatched = dispatched;
            this.nativeResult = nativeResult;
            this.nativeNumber = nativeNumber;
        }
    }

    private final Connection debugger;
    private final String registrationPrefix = UUID.randomUUID().toString();
    private long sequence;
    private final Set<Integer> retiredNumbers = new HashSet<>();
    private PlDebugBreakpointInventory inventory;
    private volatile List<Registration> registrations = List.of();
    private volatile List<Deferred> deferred = List.of();
    private volatile String state = "uninitialized";
    private volatile String observed;

    PlDebugBreakpointRegistry(Connection debugger) { this.debugger = debugger; }

    String state() { return state; }
    String observed() { return observed; }
    List<Registration> registrations() { return registrations; }
    List<Deferred> deferred() { return deferred; }
    Deferred deferred(String id) { return deferred.stream().filter(item -> item.id().equals(id)).findFirst().orElse(null); }
    boolean deferredMutable(Deferred item) { return "confirmed".equals(state) && !inventory.pending(item.program()); }

    boolean retired(int number) { return retiredNumbers.contains(number); }

    boolean enabled(Registration registration) { return inventory.entry(registration.number()).enabled(); }

    Registration legacyRegistration(int number) {
        Registration registration = registrations.stream().filter(item -> item.number() == number && item.userHold()).findFirst()
            .orElseThrow(() -> new IllegalArgumentException("The native breakpoint number has no current registration"));
        if (retiredNumbers.contains(number)) throw new IllegalArgumentException("This native breakpoint number was reused; the original registrationId is required");
        return registration;
    }

    void requireUsable() {
        if ("unknown".equals(state) || "changed".equals(state)) {
            throw new IllegalStateException("The original breakpoint inventory is " + state + "; inspect or close the original session");
        }
    }

    void verify() throws Failure {
        try {
            requireUsable();
            observed = PlDebugNative.breakpointListing(debugger);
            if (inventory == null) {
                try { inventory = PlDebugBreakpointInventory.empty(observed); }
                catch (RuntimeException error) { state = "changed"; throw error; }
            } else {
                try { inventory.requireCurrent(observed); }
                catch (RuntimeException error) { state = "changed"; throw error; }
            }
            state = "confirmed";
        } catch (Exception error) {
            if (error instanceof SQLException sql && PlDebugNative.connectionUnsafe(sql)) state = "unknown";
            throw new Failure(error, false, null, null);
        }
    }

    Mutation defer(String registrationId, PlDebugBreakpointInventory.Program program, SourceBinding source, boolean enabled) throws Failure {
        verify();
        if (source == null) throw new Failure(new IllegalArgumentException("A verified source binding is required for deferred registration"), false, null, null);
        for (Registration item : registrations) if (item.program().equals(program)) {
            if (!Objects.equals(item.source(), source)) throw new Failure(new IllegalStateException("The original breakpoint belongs to a different source reference or revision"), false, null, item.number());
            return new Mutation(item, 0, false, false);
        }
        for (Deferred item : deferred) if (item.program().equals(program)) {
            if (!item.source().equals(source)) throw new Failure(new IllegalStateException("The original deferred breakpoint belongs to a different source reference or revision"), false, null, null);
            return new Mutation(null, item, 0, false, false);
        }
        // The client tracks restored source evidence by the creating operation ID.
        Deferred item = new Deferred(registrationId, program, source, enabled, null);
        List<Deferred> updated = new ArrayList<>(deferred); updated.add(item); deferred = List.copyOf(updated);
        return new Mutation(null, item, 0, false, true);
    }

    Mutation changeDeferred(String id, Boolean enabled) throws Failure {
        verify();
        Deferred original = deferred(id);
        if (original == null) throw new Failure(new IllegalArgumentException("The original deferred breakpoint is unavailable"), false, null, null);
        if (!deferredMutable(original)) throw new Failure(new IllegalStateException("The native breakpoint number is not yet confirmed"), false, null, null);
        Deferred updated = enabled == null ? null : new Deferred(original.id(), original.program(), original.source(), enabled, null);
        List<Deferred> remaining = new ArrayList<>(deferred); remaining.remove(original);
        if (updated != null) remaining.add(updated);
        deferred = List.copyOf(remaining);
        return new Mutation(null, updated == null ? original : updated, 0, false, !Objects.equals(original, updated));
    }

    void prepareDeferred(DeferredSourceCheck sourceCheck, Runnable beforeDispatch) throws Failure {
        prepareDeferred(sourceCheck, beforeDispatch, true);
    }

    void validateQueuedDeferred(DeferredSourceCheck sourceCheck) throws Failure {
        prepareDeferred(sourceCheck, () -> {}, false);
    }

    private void prepareDeferred(DeferredSourceCheck sourceCheck, Runnable beforeDispatch, boolean arm) throws Failure {
        if (deferred.stream().noneMatch(item -> item.enabled() && item.failure() == null && (arm || inventory.pending(item.program())))) return;
        verify();
        for (Deferred item : List.copyOf(deferred)) {
            if (!item.enabled() || item.failure() != null || (!arm && !inventory.pending(item.program()))) continue;
            boolean[] dispatched = {false};
            Integer result = null, number = null;
            try {
                sourceCheck.check(item);
                if (!arm || inventory.pending(item.program())) continue;
                int[] reply = PlDebugNative.setBreakpoint(debugger, item.program(), () -> { beforeDispatch.run(); dispatched[0] = true; });
                result = reply[1]; number = result == 0 ? reply[0] : null;
                observed = PlDebugNative.breakpointListing(debugger);
                if (result == 0) {
                    var confirmed = inventory.confirmSet(item.program(), number, observed);
                    bindDeferred(item, number);
                    inventory = confirmed;
                } else if (result == 12 && !inventory.raw().equals(observed)) {
                    inventory = inventory.confirmDeferredSet(item.program(), observed);
                } else {
                    inventory.requireCurrent(observed);
                    if (result != 12 && result != 16) throw new IllegalStateException("The deferred native SET result is unconfirmed");
                    Deferred failed = new Deferred(item.id(), item.program(), item.source(), item.enabled(), result);
                    deferred = deferred.stream().map(existing -> existing.id().equals(item.id()) ? failed : existing).toList();
                }
            } catch (Exception error) {
                if (dispatched[0]) state = "unknown";
                throw new Failure(error, dispatched[0], result, number);
            }
        }
    }

    void resolveDeferredAfterControl(DeferredActivationCheck sourceCheck) throws Failure {
        if (inventory == null || !inventory.hasPending()) return;
        try {
            requireUsable();
            observed = PlDebugNative.breakpointListing(debugger);
            var resolution = inventory.resolveDeferred(observed);
            Map<Deferred, Integer> resolved = new java.util.LinkedHashMap<>();
            for (var entry : resolution.numbers().entrySet()) {
                Deferred item = deferred.stream().filter(candidate -> candidate.program().equals(entry.getKey())).findFirst()
                    .orElseThrow(() -> new IllegalStateException("The original deferred source binding is unavailable"));
                sourceCheck.check(item, entry.getValue());
                if (registrations.stream().anyMatch(existing -> existing.number() == entry.getValue())) throw new IllegalStateException("The resolved native number belongs to another registration");
                resolved.put(item, entry.getValue());
            }
            for (var entry : resolved.entrySet()) bindDeferred(entry.getKey(), entry.getValue());
            inventory = resolution.inventory();
        } catch (Exception error) {
            state = "unknown";
            throw new Failure(error, false, null, null);
        }
    }

    private void bindDeferred(Deferred item, int number) {
        if (registrations.stream().anyMatch(existing -> existing.number() == number)) throw new IllegalStateException("The native number belongs to another registration");
        List<Registration> updated = new ArrayList<>(registrations);
        updated.add(new Registration(item.id(), number, item.program(), item.source(), false, true));
        registrations = List.copyOf(updated);
        deferred = deferred.stream().filter(existing -> !existing.id().equals(item.id())).toList();
    }

    Mutation set(PlDebugBreakpointInventory.Program program, SourceBinding source, Runnable beforeDispatch) throws Failure {
        return set(program, source, false, beforeDispatch);
    }

    Mutation setInternal(PlDebugBreakpointInventory.Program program, Runnable beforeDispatch) throws Failure {
        return set(program, null, true, beforeDispatch);
    }

    private Mutation set(PlDebugBreakpointInventory.Program program, SourceBinding source, boolean internal, Runnable beforeDispatch) throws Failure {
        verify();
        for (Deferred item : deferred) if (item.program().equals(program)) {
            throw new Failure(new IllegalStateException("Use the original deferred registration before its native number is confirmed"), false, null, null);
        }
        for (Registration existing : registrations) {
            if (existing.program().equals(program)) {
                if (!internal && existing.internalHold() && !existing.userHold() && source != null) {
                    Registration claimed = new Registration(existing.id(), existing.number(), program, source, true, true);
                    registrations = registrations.stream().map(item -> item == existing ? claimed : item).toList();
                    return new Mutation(claimed, 0, false, true);
                }
                if (!internal && !existing.userHold()) throw new Failure(new IllegalArgumentException("A source reference is required to claim an internal breakpoint"), false, null, existing.number());
                if (!Objects.equals(existing.source(), source)) throw new Failure(new IllegalStateException("The original breakpoint belongs to a different source reference or revision"), false, null, existing.number());
                return new Mutation(existing, 0, false);
            }
        }
        boolean[] dispatched = {false};
        Integer result = null;
        Integer number = null;
        try {
            int[] nativeResult = PlDebugNative.setBreakpoint(debugger, program, () -> {
                beforeDispatch.run();
                dispatched[0] = true;
            });
            result = nativeResult[1];
            number = result == 0 ? nativeResult[0] : null;
            observed = PlDebugNative.breakpointListing(debugger);
            if (result != 0) {
                inventory.requireCurrent(observed);
                if (result == 12 || result == 16) return new Mutation(null, result, true);
                throw new IllegalStateException("The native SET result cannot confirm a rejected mutation (result=" + result + ")");
            }
            for (Registration existing : registrations) {
                if (existing.number() == number) throw new IllegalStateException("The native SET returned another registration's number");
            }
            PlDebugBreakpointInventory confirmed = inventory.confirmSet(program, number, observed);
            Registration registration = new Registration(registrationPrefix + ":" + (++sequence), number, program, source, internal, !internal);
            List<Registration> updated = new ArrayList<>(registrations);
            updated.add(registration);
            inventory = confirmed;
            registrations = List.copyOf(updated);
            return new Mutation(registration, 0, true);
        } catch (Exception error) {
            if (dispatched[0]) state = "unknown";
            throw new Failure(error, dispatched[0], result, number);
        }
    }

    Mutation delete(String registrationId, Runnable beforeDispatch) throws Failure {
        Registration registration = registrations.stream().filter(item -> item.id().equals(registrationId) && item.userHold()).findFirst().orElse(null);
        if (registration == null) throw new Failure(new IllegalArgumentException("The original user breakpoint registration is not available"), false, null, null);
        if (registration.internalHold()) {
            verify();
            Registration retained = new Registration(registration.id(), registration.number(), registration.program(), null, true, false);
            registrations = registrations.stream().map(item -> item == registration ? retained : item).toList();
            return new Mutation(retained, 0, false, true);
        }
        return mutate(registrationId, null, beforeDispatch);
    }

    Mutation releaseInternal(String registrationId, Runnable beforeDispatch) throws Failure {
        Registration registration = registrations.stream().filter(item -> item.id().equals(registrationId) && item.internalHold()).findFirst().orElse(null);
        if (registration == null) throw new Failure(new IllegalArgumentException("The original internal breakpoint registration is not available"), false, null, null);
        if (registration.userHold()) {
            verify();
            Registration retained = new Registration(registration.id(), registration.number(), registration.program(), registration.source(), false, true);
            registrations = registrations.stream().map(item -> item == registration ? retained : item).toList();
            return new Mutation(retained, 0, false, true);
        }
        return mutate(registrationId, null, beforeDispatch);
    }

    Mutation enabled(String registrationId, boolean enabled, Runnable beforeDispatch) throws Failure {
        return mutate(registrationId, enabled, beforeDispatch);
    }

    private Mutation mutate(String registrationId, Boolean enabled, Runnable beforeDispatch) throws Failure {
        Registration registration = registrations.stream().filter(item -> item.id().equals(registrationId)).findFirst().orElse(null);
        if (registration == null) throw new Failure(new IllegalArgumentException("The original breakpoint registration is not available"), false, null, null);
        verify();
        if (enabled != null && inventory.entry(registration.number()).enabled() == enabled) {
            return new Mutation(registration, 0, false);
        }
        boolean[] dispatched = {false};
        Integer result = null;
        try {
            Runnable mark = () -> { beforeDispatch.run(); dispatched[0] = true; };
            result = enabled == null ? PlDebugNative.deleteBreakpoint(debugger, registration.number(), mark)
                : PlDebugNative.toggleBreakpoint(debugger, registration.number(), enabled, mark);
            observed = PlDebugNative.breakpointListing(debugger);
            if (result == 13) {
                PlDebugBreakpointInventory absent = inventory.confirmDelete(registration.number(), observed);
                registrations = registrations.stream().filter(item -> !item.id().equals(registrationId)).toList();
                retiredNumbers.add(registration.number());
                inventory = absent;
                return new Mutation(registration, result, true);
            }
            if (result == 14 || (enabled == null && result == 15)) {
                inventory.requireCurrent(observed);
                if (result == 15) state = "changed";
                return new Mutation(registration, result, true);
            }
            if (result != 0) throw new IllegalStateException("The native breakpoint mutation was not confirmed (result=" + result + ")");
            PlDebugBreakpointInventory confirmed = enabled == null ? inventory.confirmDelete(registration.number(), observed)
                : inventory.confirmEnabled(registration.number(), enabled, observed);
            if (enabled == null) {
                registrations = registrations.stream().filter(item -> !item.id().equals(registrationId)).toList();
                retiredNumbers.add(registration.number());
            }
            inventory = confirmed;
            return new Mutation(registration, 0, true);
        } catch (Exception error) {
            if (dispatched[0]) state = "unknown";
            throw new Failure(error, dispatched[0], result, registration.number());
        }
    }
}

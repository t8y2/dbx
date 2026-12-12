package com.dbx.agent.oceanbaseoracle;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.LinkedHashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.regex.Pattern;

/** Verified record boundaries in OB's documented, unescaped breakpoint listing. */
final class PlDebugBreakpointInventory {
    static final String EMPTY = "=+=+ No breakpoint listing available +=+=";

    record Program(String owner, String name, int namespace, int line) {}
    record Entry(Integer number, Program program, String text, boolean enabled) {}
    record Resolution(PlDebugBreakpointInventory inventory, Map<Program, Integer> numbers) {}

    private final String raw;
    private final List<Entry> entries;

    private PlDebugBreakpointInventory(String raw, List<Entry> entries) {
        this.raw = raw;
        this.entries = List.copyOf(entries);
    }

    static PlDebugBreakpointInventory empty(String listing) {
        if (!EMPTY.equals(listing)) throw new IllegalStateException("The original breakpoint inventory is not confirmed empty");
        return new PlDebugBreakpointInventory(listing, List.of());
    }

    String raw() { return raw; }
    List<Entry> entries() { return entries; }

    void requireCurrent(String listing) {
        if (!raw.equals(listing)) throw new IllegalStateException("The native breakpoint inventory changed outside the original operation");
    }

    Entry entry(int number) {
        return entries.stream().filter(entry -> Objects.equals(entry.number(), number)).findFirst()
            .orElseThrow(() -> new IllegalStateException("The native breakpoint number has no confirmed registration"));
    }

    PlDebugBreakpointInventory confirmSet(Program program, int number, String listing) {
        if (number <= 0) throw new IllegalStateException("The native breakpoint number was not returned");
        for (Entry entry : entries) {
            if (Objects.equals(entry.number(), number)) {
                if (!entry.program().equals(program)) throw new IllegalStateException("The native breakpoint number belongs to a different program registration");
                requireCurrent(listing);
                return this;
            }
        }
        return confirmInsertion(program, number, listing, activeRecord(program, number));
    }

    boolean pending(Program program) {
        return entries.stream().anyMatch(entry -> entry.number() == null && entry.program().equals(program));
    }

    boolean hasPending() { return entries.stream().anyMatch(entry -> entry.number() == null); }

    PlDebugBreakpointInventory confirmDeferredSet(Program program, String listing) {
        if (pending(program)) throw new IllegalStateException("The original deferred breakpoint is already queued");
        String text = "  unused. " + program.owner() + "." + program.name() + ", Line " + program.line() + "\n";
        return confirmInsertion(program, null, listing, Pattern.compile("\\A" + Pattern.quote(text) + "\\z"));
    }

    private PlDebugBreakpointInventory confirmInsertion(Program program, Integer number, String listing, Pattern record) {
        Objects.requireNonNull(program.owner(), "A confirmed native program owner is required");
        Objects.requireNonNull(program.name(), "A confirmed native program name is required");
        String body = body(entries);
        int boundary = 0;
        int insertion = -1;
        String inserted = null;
        if (listing == null) throw new IllegalStateException("The native breakpoint inventory was not returned after SET");
        for (int index = 0; index <= entries.size(); index++) {
            String before = body.substring(0, boundary);
            String after = body.substring(boundary);
            if (listing.length() >= body.length() && listing.startsWith(before) && listing.endsWith(after)) {
                String candidate = listing.substring(boundary, listing.length() - after.length());
                if (record.matcher(candidate).matches()) {
                    if (insertion >= 0) throw new IllegalStateException("The native breakpoint insertion has multiple complete matches");
                    insertion = index;
                    inserted = candidate;
                }
            }
            if (index < entries.size()) boundary += entries.get(index).text().length();
        }
        if (insertion < 0) throw new IllegalStateException("The native breakpoint insertion could not be confirmed without changing the existing inventory");
        List<Entry> updated = new ArrayList<>(entries);
        updated.add(insertion, new Entry(number, program, inserted, true));
        return new PlDebugBreakpointInventory(listing, updated);
    }

    Resolution resolveDeferred(String listing) {
        if (raw.equals(listing)) return new Resolution(this, Map.of());
        if (listing == null) throw new IllegalStateException("The native breakpoint inventory was not returned after control");
        var numbers = new HashSet<Integer>();
        for (Entry entry : entries) if (entry.number() != null) numbers.add(entry.number());
        Map<Program, Integer> resolved = new LinkedHashMap<>();
        List<Entry> updated = new ArrayList<>();
        int offset = 0;
        for (Entry entry : entries) {
            if (listing.startsWith(entry.text(), offset)) {
                updated.add(entry); offset += entry.text().length(); continue;
            }
            if (entry.number() != null) throw new IllegalStateException("An existing native breakpoint changed during deferred registration");
            var prefix = Pattern.compile(" {0,2}([1-9][0-9]{0,9})\\. ").matcher(listing).region(offset, listing.length());
            if (!prefix.lookingAt()) throw new IllegalStateException("The original deferred breakpoint is missing or changed");
            int number;
            try { number = Integer.parseInt(prefix.group(1)); }
            catch (NumberFormatException error) { throw new IllegalStateException("The deferred breakpoint number is outside its supported range", error); }
            var record = Pattern.compile(activeRecordText(entry.program(), number)).matcher(listing).region(offset, listing.length());
            if (!record.lookingAt() || !numbers.add(number)) throw new IllegalStateException("The deferred native breakpoint identity could not be confirmed");
            updated.add(new Entry(number, entry.program(), listing.substring(offset, record.end()), true));
            if (resolved.put(entry.program(), number) != null) throw new IllegalStateException("The deferred native program has conflicting registrations");
            offset = record.end();
        }
        if (offset != listing.length()) throw new IllegalStateException("The complete deferred breakpoint inventory contains an unexpected change");
        return new Resolution(new PlDebugBreakpointInventory(listing, updated), Map.copyOf(resolved));
    }

    PlDebugBreakpointInventory confirmDelete(int number, String listing) {
        Entry original = entry(number);
        List<Entry> updated = new ArrayList<>(entries);
        updated.remove(original);
        requireExpected(updated, listing);
        return new PlDebugBreakpointInventory(listing, updated);
    }

    PlDebugBreakpointInventory confirmEnabled(int number, boolean enabled, String listing) {
        Entry original = entry(number);
        String suffix = original.enabled() ? " \n" : " Disabled.\n";
        String text = original.text().substring(0, original.text().length() - suffix.length())
            + (enabled ? " \n" : " Disabled.\n");
        List<Entry> updated = new ArrayList<>(entries);
        updated.set(updated.indexOf(original), new Entry(number, original.program(), text, enabled));
        requireExpected(updated, listing);
        return new PlDebugBreakpointInventory(listing, updated);
    }

    private static void requireExpected(List<Entry> entries, String listing) {
        String expected = entries.isEmpty() ? EMPTY : body(entries);
        if (!expected.equals(listing)) throw new IllegalStateException("The native breakpoint mutation did not preserve the complete expected inventory");
    }

    private static String body(List<Entry> entries) {
        StringBuilder text = new StringBuilder();
        for (Entry entry : entries) text.append(entry.text());
        return text.toString();
    }

    private static Pattern activeRecord(Program program, int number) {
        return Pattern.compile("\\A" + activeRecordText(program, number) + "\\z");
    }

    private static String activeRecordText(Program program, int number) {
        String prefix = String.format(Locale.ROOT, "%3d. ", number) + program.owner() + "." + program.name()
            + ", Line " + program.line() + " [offset (";
        String integer = "[ \\t]*[+-]?[0-9]+";
        return Pattern.quote(prefix) + integer + "," + integer + "\\)," + integer + "\\] \\n";
    }
}

package com.dbx.agent.oceanbaseoracle;

import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.Map;
import static com.dbx.agent.oceanbaseoracle.PlDebugTestJdbc.empty;
import static com.dbx.agent.oceanbaseoracle.PlDebugTestJdbc.proxy;

final class PlDebugBreakpointTestJdbc {
    private PlDebugBreakpointTestJdbc() {}

    record Item(PlDebugBreakpointInventory.Program program, boolean enabled) {}

    static final class Server {
        final Map<Integer, Item> records = new LinkedHashMap<>();
        final java.util.Deque<Integer> numbers = new java.util.ArrayDeque<>();
        int nextNumber = 1;
        int reads;
        int sets;
        int writes;
        int setResult;
        PlDebugBreakpointInventory.Program lastSet;
        int failReadAt;
        String readFailureState = "08006";
        SQLException readFailure;
        int mutationResult;
        boolean removeOnRefusal;
        boolean missingSetNumber;
        boolean ignoreToggle;
        boolean appendUnusedOnRefusal;
        String unused = "";

        void activateDeferred(PlDebugBreakpointInventory.Program program, int number) {
            unused = "";
            records.put(number, new Item(program, true));
            nextNumber = Math.max(nextNumber, number + 1);
        }

        String listing() {
            if (records.isEmpty() && unused.isEmpty()) return PlDebugBreakpointInventory.EMPTY;
            StringBuilder result = new StringBuilder();
            records.forEach((number, item) -> result.append(String.format(java.util.Locale.ROOT, "%3d. ", number))
                .append(item.program.owner()).append('.').append(item.program.name()).append(", Line ").append(item.program.line())
                .append(" [offset (\t0,  0),  0] ").append(item.enabled ? "" : "Disabled.").append('\n'));
            return result.append(unused).toString();
        }

        Connection connection() {
            return proxy(Connection.class, (method, args) -> {
                if (!method.getName().equals("prepareCall")) return empty(method.getReturnType());
                String sql = (String) args[0];
                boolean read = sql.contains("SHOW_BREAKPOINTS");
                boolean set = sql.contains("set_breakpoint(");
                boolean delete = sql.contains("delete_breakpoint(");
                boolean enable = sql.contains("enable_breakpoint(");
                Map<Integer, Object> inputs = new LinkedHashMap<>();
                Map<Integer, Integer> outputs = new LinkedHashMap<>();
                boolean[] wasNull = {false};
                return proxy(CallableStatement.class, (member, values) -> {
                    switch (member.getName()) {
                        case "setString", "setInt": inputs.put((int) values[0], values[1]); return null;
                        case "execute":
                            if (read) {
                                if (++reads == failReadAt) throw readFailure != null ? readFailure : new SQLException("Inventory response was lost", readFailureState);
                            } else if (set) {
                                sets++; writes++; outputs.put(6, setResult);
                                if (setResult == 0) {
                                    int number = numbers.isEmpty() ? nextNumber++ : numbers.removeFirst();
                                    nextNumber = Math.max(nextNumber, number + 1);
                                    lastSet = new PlDebugBreakpointInventory.Program((String) inputs.get(1), (String) inputs.get(2), (int) inputs.get(3), (int) inputs.get(4));
                                    records.put(number, new Item(lastSet, true));
                                    if (!missingSetNumber) outputs.put(5, number);
                                } else if (appendUnusedOnRefusal) {
                                    unused += "  unused. " + inputs.get(1) + "." + inputs.get(2) + ", Line " + inputs.get(4) + "\n";
                                }
                            } else {
                                writes++;
                                int number = (int) inputs.get(2);
                                Item existing = records.get(number);
                                outputs.put(1, existing == null ? 13 : mutationResult);
                                if (mutationResult != 0) {
                                    if (removeOnRefusal) records.remove(number);
                                } else if (existing != null) {
                                    if (delete) records.remove(number);
                                    else if (!ignoreToggle) records.put(number, new Item(existing.program, enable));
                                }
                            }
                            return false;
                        case "getString": return listing();
                        case "getInt":
                            Integer value = outputs.get((int) values[0]);
                            wasNull[0] = value == null;
                            return value == null ? 0 : value;
                        case "wasNull": return wasNull[0];
                        default: return empty(member.getReturnType());
                    }
                });
            });
        }
    }
}

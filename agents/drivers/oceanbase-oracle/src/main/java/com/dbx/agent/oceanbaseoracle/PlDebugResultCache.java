package com.dbx.agent.oceanbaseoracle;

import com.google.gson.Gson;
import static com.dbx.agent.oceanbaseoracle.PlConnectionErrors.connectionFailure;
import java.io.IOException;
import java.io.InputStream;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.ArrayList;
import java.util.Map;
import java.util.UUID;

final class PlDebugResultCache {
    static final int MAX_BYTES = 16 * 1024 * 1024;
    static final int MAX_PAGE_UNITS = 64 * 1024;
    private static final int METADATA_RESERVE = 4096;
    private static final Gson JSON = new Gson();
    private final String generation = UUID.randomUUID().toString();
    private final int budget;
    private static final int MAX_ROWS_PAGE_BYTES = 64 * 1024;
    private final boolean paged;
    private final Map<String, Entry> entries = new LinkedHashMap<>();
    private int used;
    private int reserved;
    private record RowChild(String id, int bytes) {}
    private final ThreadLocal<List<RowChild>> rowChildren = new ThreadLocal<>();

    private record CursorRow(List<Map<String, Object>> cells, int bytes) {}
    private record Entry(Map<String, Object> manifest, String text, byte[] binary, List<CursorRow> rows) {}

    PlDebugResultCache() { this(MAX_BYTES); }
    static PlDebugResultCache ordinary() { return new PlDebugResultCache(MAX_BYTES, false); }
    synchronized List<Map<String, Object>> snapshotData() {
        List<Map<String, Object>> result = new ArrayList<>();
        for (Entry entry : entries.values()) {
            Map<String, Object> item = new LinkedHashMap<>(entry.manifest());
            if (entry.rows() != null) item.put("rows", entry.rows().stream().map(CursorRow::cells).toList());
            else item.put("data", entry.text() != null ? entry.text() : Base64.getEncoder().encodeToString(entry.binary()));
            result.add(item);
        }
        return result;
    }
    PlDebugResultCache(int budget) { this(budget, true); }

    private PlDebugResultCache(int budget, boolean paged) {
        this.paged = paged;
        if (budget < METADATA_RESERVE || budget > MAX_BYTES) throw new IllegalArgumentException("Invalid result cache budget");
        this.budget = budget;
    }

    Map<String, Object> text(Reader reader, String errorPath) {
        return text(reader, errorPath, true);
    }

    Map<String, Object> text(Reader reader, String errorPath, boolean sourceComplete) {
        return text(reader,errorPath,sourceComplete,null);
    }

    Map<String, Object> text(Reader reader, String errorPath, boolean sourceComplete,String sourceError) {
        reader = new java.io.BufferedReader(reader);
        int remaining = remaining();
        StringBuilder text = new StringBuilder();
        int bytes = 0;
        boolean complete = false;
        boolean connectionUnsafe = false;
        String error = sourceError;
        try {
            while (true) {
                int first = reader.read();
                if (first < 0) { complete = true; break; }
                String next;
                if (Character.isHighSurrogate((char) first)) {
                    int second = reader.read();
                    if (second < 0 || !Character.isLowSurrogate((char) second)) {
                        error = "invalid_utf16"; break;
                    }
                    next = new String(new char[]{(char) first, (char) second});
                } else {
                    if (Character.isLowSurrogate((char) first)) { error = "invalid_utf16"; break; }
                    next = Character.toString((char) first);
                }
                int cost = next.getBytes(StandardCharsets.UTF_8).length;
                if (cost > remaining - bytes) break;
                text.append(next); bytes += cost;
            }
        } catch (IOException failure) { error = "read_failed"; connectionUnsafe = connectionFailure(failure); }
        return retain("utf16", text.toString(), null, bytes, complete && sourceComplete, error, errorPath, connectionUnsafe);
    }

    Map<String, Object> binary(InputStream stream, String errorPath) {
        return binary(stream, errorPath, true);
    }

    Map<String, Object> binary(InputStream stream, String errorPath, boolean sourceComplete) {
        int remaining = remaining();
        int capacity = remaining / 4 * 3;
        var data = new java.io.ByteArrayOutputStream(Math.min(capacity, 8192));
        boolean complete = false;
        boolean connectionUnsafe = false;
        String error = null;
        try {
            byte[] chunk = new byte[8192];
            while (data.size() < capacity) {
                int count = stream.read(chunk, 0, Math.min(chunk.length, capacity - data.size()));
                if (count < 0) { complete = true; break; }
                if (count == 0) {
                    int one = stream.read();
                    if (one < 0) { complete = true; break; }
                    data.write(one);
                } else data.write(chunk, 0, count);
            }
            if (!complete && data.size() == capacity) complete = stream.read() < 0;
        } catch (IOException failure) { error = "read_failed"; connectionUnsafe = connectionFailure(failure); }
        byte[] bytes = data.toByteArray();
        return retain("base64", null, bytes, 4 * ((bytes.length + 2) / 3), complete && sourceComplete, error, errorPath, connectionUnsafe);
    }

    synchronized int remaining() {
        if (budget - used - reserved < METADATA_RESERVE) throw new IllegalStateException("The debugger result cache budget is exhausted");
        return budget - used - reserved - METADATA_RESERVE;
    }

    Map<String, Object> rows(java.sql.ResultSet cursor, int maxRows, String errorPath) throws java.sql.SQLException {
        if (maxRows < 1 || maxRows > 100_000) throw new IllegalArgumentException("Invalid cursor row limit");
        List<Map<String, Object>> columns = new ArrayList<>();
        List<CursorRow> retained = new ArrayList<>();
        boolean complete = false, truncated = false, releaseUnknown = false, locatorReleaseUnknown = false, connectionUnsafe = false;
        String error = null;
        String sqlState = null;
        Integer vendorCode = null;
        int rowReservation;
        synchronized (this) {
            rowReservation = budget - used - reserved >= 2 * METADATA_RESERVE ? METADATA_RESERVE : 0;
            reserved += rowReservation;
        }
        try {
            var meta = cursor.getMetaData();
            int count = meta.getColumnCount();
            if (count < 1 || count > 1024) throw new java.sql.SQLException("Cursor column count exceeds its metadata limit");
            for (int i = 1; i <= count; i++) {
                Map<String,Object> column = new LinkedHashMap<>();
                column.put("name", meta.getColumnLabel(i));
                column.put("jdbcType", meta.getColumnType(i));
                column.put("typeName", meta.getColumnTypeName(i));
                columns.add(java.util.Collections.unmodifiableMap(column));
            }
            if (JSON.toJson(columns).getBytes(StandardCharsets.UTF_8).length > METADATA_RESERVE / 2) {
                columns.clear();
                throw new java.sql.SQLException("Cursor column metadata exceeds its result budget");
            }
            // Allow for JSON escapes (up to six bytes per UTF-16 unit) on wide debug rows.
            int inlineLimit = paged ? Math.min(1024, (MAX_ROWS_PAGE_BYTES - METADATA_RESERVE) / (6 * count)) : 1024;
            if (rowReservation == 0) truncated = true;
            while (rowReservation != 0) {
                if (!cursor.next()) { complete = true; break; }
                if (retained.size() == maxRows) { truncated = true; break; }
                List<RowChild> children = new ArrayList<>();
                rowChildren.set(children);
                boolean keepChildren = false;
                try {
                List<Map<String, Object>> row = new ArrayList<>();
                boolean partial = false;
                for (int i = 1; i <= count; i++) {
                    Map<String,Object> cell = new LinkedHashMap<>();
                    try {
                        int jdbcType = (int) columns.get(i - 1).get("jdbcType");
                        Object value = jdbcType == java.sql.Types.NUMERIC || jdbcType == java.sql.Types.DECIMAL
                            ? cursor.getBigDecimal(i) : cursor.getObject(i);
                        if (value == null) cell.put("state", "null");
                        else if (value instanceof java.sql.Clob clob) {
                            try (Reader reader = clob.getCharacterStream()) { cell.put("resultRef", text(reader, errorPath + "[" + retained.size() + "][" + (i - 1) + "]")); }
                            finally { try { clob.free(); } catch (java.sql.SQLException failure) { cell.put("locatorReleaseState", "unknown"); locatorReleaseUnknown = true; connectionUnsafe |= connectionFailure(failure); } }
                            cell.put("state", Boolean.TRUE.equals(((Map<?,?>) cell.get("resultRef")).get("complete")) ? "value" : "partial");
                        } else if (value instanceof java.sql.Blob blob) {
                            try (InputStream stream = blob.getBinaryStream()) { cell.put("resultRef", binary(stream, errorPath + "[" + retained.size() + "][" + (i - 1) + "]")); }
                            finally { try { blob.free(); } catch (java.sql.SQLException failure) { cell.put("locatorReleaseState", "unknown"); locatorReleaseUnknown = true; connectionUnsafe |= connectionFailure(failure); } }
                            cell.put("state", Boolean.TRUE.equals(((Map<?,?>) cell.get("resultRef")).get("complete")) ? "value" : "partial");
                        } else if (value instanceof byte[] bytes) {
                            cell.put("resultRef", binary(new java.io.ByteArrayInputStream(bytes), errorPath));
                            cell.put("state", Boolean.TRUE.equals(((Map<?,?>) cell.get("resultRef")).get("complete")) ? "value" : "partial");
                        } else if (value instanceof Number || value instanceof Boolean || value instanceof CharSequence
                            || value instanceof java.sql.Date || value instanceof java.sql.Time || value instanceof java.sql.Timestamp) {
                            String textValue = value instanceof java.math.BigDecimal number ? number.toPlainString() : value.toString();
                            if (textValue.length() > inlineLimit) {
                                Map<String,Object> reference = text(new java.io.StringReader(textValue), errorPath);
                                cell.put("resultRef", reference);
                                cell.put("state", Boolean.TRUE.equals(reference.get("complete")) ? "value" : "partial");
                            } else { cell.put("value", textValue); cell.put("state", "value"); }
                        } else { cell.put("state", "unavailable"); cell.put("error", "Unsupported cursor cell type"); }
                    } catch (java.sql.SQLException | java.io.IOException | RuntimeException failure) {
                        cell.put("state", cell.containsKey("resultRef") ? "partial" : "error");
                        cell.put("error", "Cursor cell could not be retained completely");
                        if (failure instanceof IllegalStateException) { cell.put("error", "budget_exceeded"); truncated = true; }
                        if (failure instanceof java.sql.SQLException sql) { cell.put("sqlState", sql.getSQLState()); cell.put("vendorCode", sql.getErrorCode()); }
                        connectionUnsafe |= connectionFailure(failure);
                    }
                    if (cell.containsKey("locatorReleaseState") && !"error".equals(cell.get("state"))) cell.put("state", "partial");
                    if (cell.get("resultRef") instanceof Map<?,?> reference && Boolean.TRUE.equals(reference.get("truncated"))) truncated = true;
                    if (cell.get("resultRef") instanceof Map<?,?> reference && "unverified".equals(reference.get("connectionSafety"))) connectionUnsafe = true;
                    if (!List.of("value", "null").contains(cell.get("state"))) partial = true;
                    row.add(java.util.Collections.unmodifiableMap(cell));
                }
                int cost = JSON.toJson(row).getBytes(StandardCharsets.UTF_8).length;
                if (paged && cost + 2 > MAX_ROWS_PAGE_BYTES) {
                    truncated = true;
                    break;
                }
                synchronized (this) {
                    int available = Math.max(0, budget - used - reserved - METADATA_RESERVE);
                    if (cost > available) {
                        if (cost > rowReservation - 3072) { truncated = true; break; }
                        rowReservation -= cost;
                        reserved -= cost;
                    }
                    used += cost;
                }
                retained.add(new CursorRow(List.copyOf(row), cost));
                keepChildren = true;
                if (partial) { error = "cursor_cell_incomplete"; break; }
                } finally {
                    rowChildren.remove();
                    if (!keepChildren) synchronized (this) {
                        for (RowChild child : children) if (entries.remove(child.id()) != null) used -= child.bytes();
                    }
                }
            }
        } catch (java.sql.SQLException failure) {
            error = "cursor_read_failed";
            sqlState = failure.getSQLState(); vendorCode = failure.getErrorCode();
            connectionUnsafe |= connectionFailure(failure);
        } catch (RuntimeException failure) {
            error = "cursor_read_failed";
        } finally {
            try { cursor.close(); } catch (java.sql.SQLException | RuntimeException failure) { releaseUnknown = true; connectionUnsafe |= connectionFailure(failure); }
        }
        complete = complete && error == null && !releaseUnknown;
        String id = UUID.randomUUID().toString();
        Map<String,Object> manifest = new LinkedHashMap<>();
        manifest.put("generation", generation); manifest.put("resultId", id); manifest.put("kind", "rows");
        manifest.put("columns", List.copyOf(columns)); manifest.put("length", retained.size()); manifest.put("lengthUnit", "rows");
        manifest.put("complete", complete); manifest.put("truncated", truncated); manifest.put("state", complete ? "available" : "partial");
        if (error != null) manifest.put("error", error);
        if (sqlState != null) manifest.put("sqlState", sqlState);
        if (vendorCode != null) manifest.put("vendorCode", vendorCode);
        if (errorPath != null) manifest.put("errorPath", errorPath);
        if (releaseUnknown) manifest.put("cursorReleaseState", "unknown");
        if (locatorReleaseUnknown) manifest.put("locatorReleaseState", "unknown");
        if (connectionUnsafe) manifest.put("connectionSafety", "unverified");
        int metadata = JSON.toJson(manifest).getBytes(StandardCharsets.UTF_8).length;
        synchronized (this) {
            reserved -= rowReservation;
            if (metadata > METADATA_RESERVE || metadata > budget - used - reserved) throw new IllegalStateException("Cursor result metadata exceeds its cache budget");
            Map<String,Object> frozen = java.util.Collections.unmodifiableMap(manifest);
            entries.put(id, new Entry(frozen, null, null, List.copyOf(retained)));
            used += metadata;
            return frozen;
        }
    }

    private synchronized Map<String, Object> retain(String encoding, String text, byte[] binary, int bytes,
                                      boolean complete, String error, String errorPath, boolean connectionUnsafe) {
        String id = UUID.randomUUID().toString();
        Map<String, Object> manifest = new LinkedHashMap<>();
        manifest.put("generation", generation);
        manifest.put("resultId", id);
        manifest.put("encoding", encoding);
        manifest.put("length", text == null ? binary.length : text.length());
        manifest.put("lengthUnit", text == null ? "bytes" : "utf16");
        manifest.put("complete", complete);
        manifest.put("truncated", !complete && (error == null||"budget_exceeded".equals(error)));
        manifest.put("state", complete ? "available" : "partial");
        if (error != null) manifest.put("error", error);
        if (errorPath != null) manifest.put("errorPath", errorPath);
        if (connectionUnsafe) manifest.put("connectionSafety", "unverified");
        int metadata = JSON.toJson(manifest).getBytes(StandardCharsets.UTF_8).length;
        if (metadata > METADATA_RESERVE || bytes + metadata > budget - used - reserved) {
            throw new IllegalStateException("The debugger result metadata exceeds its cache budget");
        }
        var frozen = Map.copyOf(manifest);
        entries.put(id, new Entry(frozen, text, binary, null));
        used += bytes + metadata;
            List<RowChild> children = rowChildren.get();
            if (children != null) children.add(new RowChild(id, bytes + metadata));
        return frozen;
    }

    synchronized java.util.List<Map<String, Object>> manifests() {
        return entries.values().stream().map(Entry::manifest).toList();
    }

    synchronized Map<String, Object> page(String requestedGeneration, String id, int offset, int limit) {
        Entry entry = entries.get(id);
        if (!generation.equals(requestedGeneration) || entry == null) throw new IllegalArgumentException("Unknown debugger result identity");
        if (entry.rows() != null) {
            int length = entry.rows().size();
            if (offset < 0 || offset > length || limit < 1 || limit > 1000) throw new IllegalArgumentException("Invalid row result page bounds");
            List<List<Map<String, Object>>> rows = new ArrayList<>();
            int bytes = 2; // JSON array brackets
            int end = offset;
            while (end < length && rows.size() < limit) {
                CursorRow row = entry.rows().get(end);
                int cost = row.bytes() + (rows.isEmpty() ? 0 : 1);
                if (bytes + cost > MAX_ROWS_PAGE_BYTES) break;
                rows.add(row.cells());
                bytes += cost;
                end++;
            }
            Map<String, Object> result = new LinkedHashMap<>(entry.manifest());
            result.put("offset", offset);
            result.put("nextOffset", end);
            result.put("eof", end == length);
            result.put("rows", List.copyOf(rows));
            return result;
        }
        int length = entry.text() == null ? entry.binary().length : entry.text().length();
        if (offset < 0 || offset > length || limit < 1 || limit > MAX_PAGE_UNITS) throw new IllegalArgumentException("Invalid debugger result page bounds");
        int end = (int) Math.min(length, (long) offset + limit);
        String data;
        if (entry.text() != null) {
            if (offset > 0 && offset < length && Character.isLowSurrogate(entry.text().charAt(offset))) {
                throw new IllegalArgumentException("A result offset cannot split a surrogate pair");
            }
            if (end < length && end > offset && Character.isHighSurrogate(entry.text().charAt(end - 1))) end--;
            if (end == offset && offset < length) throw new IllegalArgumentException("The page limit cannot contain the next surrogate pair");
            data = entry.text().substring(offset, end);
        } else data = Base64.getEncoder().encodeToString(java.util.Arrays.copyOfRange(entry.binary(), offset, end));
        Map<String, Object> result = new LinkedHashMap<>(entry.manifest());
        result.put("offset", offset);
        result.put("nextOffset", end);
        result.put("eof", end == length);
        result.put("data", data);
        return Map.copyOf(result);
    }
}

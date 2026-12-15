package com.dbx.agent.kafka;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Read-only Avro binary decoder that renders a datum as JSON for message browsing.
 *
 * <p>Union branches are written without the type wrapper used by Avro's JSON encoding, and
 * {@code decimal} values are written as plain decimal strings. Other logical types keep their
 * underlying value. Input is untrusted: every length is checked against the remaining bytes, and
 * a datum must consume the whole payload, so a mismatched schema is reported instead of shown.
 */
final class AvroJsonDecoder {
    private static final int MAX_DEPTH = 200;
    // Items of zero-width types (null, empty records) use no input, so bytes cannot bound them.
    private static final int MAX_VALUES = 1_000_000;

    private final ByteBuffer input;
    private int values;

    private AvroJsonDecoder(ByteBuffer input) {
        this.input = input.slice().order(ByteOrder.LITTLE_ENDIAN);
    }

    static JsonElement decode(Schema schema, ByteBuffer payload) {
        AvroJsonDecoder decoder = new AvroJsonDecoder(payload);
        JsonElement value = decoder.read(schema, 0);
        if (decoder.input.hasRemaining()) {
            throw new IllegalArgumentException("Avro payload has " + decoder.input.remaining() + " unread bytes");
        }
        return value;
    }

    private JsonElement read(Schema schema, int depth) {
        if (depth > MAX_DEPTH || ++values > MAX_VALUES) {
            throw new IllegalArgumentException("Avro value is too large or too deeply nested");
        }
        return switch (schema.type) {
            case "null" -> JsonNull.INSTANCE;
            case "boolean" -> new JsonPrimitive(readBoolean());
            case "int" -> new JsonPrimitive(readInt());
            case "long" -> new JsonPrimitive(readLong());
            case "float" -> {
                require(4);
                float value = input.getFloat();
                yield Float.isFinite(value) ? new JsonPrimitive(value) : new JsonPrimitive(Float.toString(value));
            }
            case "double" -> {
                require(8);
                double value = input.getDouble();
                yield Double.isFinite(value) ? new JsonPrimitive(value) : new JsonPrimitive(Double.toString(value));
            }
            case "bytes" -> bytesValue(schema, readBytes(readLength()));
            case "fixed" -> bytesValue(schema, readBytes(schema.size));
            case "string" -> new JsonPrimitive(readString());
            case "enum" -> new JsonPrimitive(schema.symbols.get(readIndex(schema.symbols.size())));
            case "union" -> read(schema.children.get(readIndex(schema.children.size())), depth + 1);
            case "record" -> {
                JsonObject record = new JsonObject();
                for (int i = 0; i < schema.children.size(); i++) {
                    record.add(schema.symbols.get(i), read(schema.children.get(i), depth + 1));
                }
                yield record;
            }
            case "array" -> {
                JsonArray array = new JsonArray();
                for (long count = readBlockCount(); count != 0; count = readBlockCount()) {
                    for (long i = 0; i < count; i++) array.add(read(schema.children.get(0), depth + 1));
                }
                yield array;
            }
            case "map" -> {
                JsonObject map = new JsonObject();
                for (long count = readBlockCount(); count != 0; count = readBlockCount()) {
                    for (long i = 0; i < count; i++) map.add(readString(), read(schema.children.get(0), depth + 1));
                }
                yield map;
            }
            default -> throw new IllegalArgumentException("Unsupported Avro type: " + schema.type);
        };
    }

    private static JsonElement bytesValue(Schema schema, byte[] bytes) {
        if (schema.decimalScale >= 0 && bytes.length > 0) {
            return new JsonPrimitive(new BigDecimal(new BigInteger(bytes), schema.decimalScale).toPlainString());
        }
        // Same mapping as Avro's JSON encoding: one code point per byte.
        return new JsonPrimitive(new String(bytes, StandardCharsets.ISO_8859_1));
    }

    private void require(int count) {
        if (count < 0 || count > input.remaining()) {
            throw new IllegalArgumentException("Avro payload ended unexpectedly");
        }
    }

    private boolean readBoolean() {
        require(1);
        byte value = input.get();
        if (value != 0 && value != 1) throw new IllegalArgumentException("Invalid Avro boolean: " + value);
        return value == 1;
    }

    private long readLong() {
        long value = 0;
        for (int shift = 0; shift < 64; shift += 7) {
            require(1);
            byte next = input.get();
            value |= (next & 0x7FL) << shift;
            if (next >= 0) return (value >>> 1) ^ -(value & 1);
        }
        throw new IllegalArgumentException("Invalid Avro variable-length integer");
    }

    private int readInt() {
        long value = readLong();
        if (value != (int) value) throw new IllegalArgumentException("Avro int is out of range: " + value);
        return (int) value;
    }

    private int readLength() {
        long length = readLong();
        if (length < 0 || length > input.remaining()) {
            throw new IllegalArgumentException("Invalid Avro length: " + length);
        }
        return (int) length;
    }

    private int readIndex(int size) {
        long index = readLong();
        if (index < 0 || index >= size) throw new IllegalArgumentException("Invalid Avro branch or symbol: " + index);
        return (int) index;
    }

    private long readBlockCount() {
        long count = readLong();
        if (count < 0) {
            readLong(); // A negative count is followed by the block's size in bytes.
            count = -count;
        }
        if (count < 0 || count > MAX_VALUES) throw new IllegalArgumentException("Invalid Avro block count: " + count);
        return count;
    }

    private byte[] readBytes(int length) {
        require(length);
        byte[] bytes = new byte[length];
        input.get(bytes);
        return bytes;
    }

    private String readString() {
        try {
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(readBytes(readLength()))).toString();
        } catch (CharacterCodingException e) {
            throw new IllegalArgumentException("Invalid UTF-8 in Avro string", e);
        }
    }

    /** The parts of an Avro schema needed to read data. Named types may refer to themselves. */
    static final class Schema {
        private final String type;
        private final List<Schema> children = new ArrayList<>(); // fields, branches, or the item/value type
        private final List<String> symbols = new ArrayList<>(); // field names or enum symbols
        private int size;
        private int decimalScale = -1;

        private Schema(String type) {
            this.type = type;
        }

        /**
         * Parses a schema. Named types are added to {@code names}, so referenced schemas can be
         * parsed first with the same map.
         */
        static Schema parse(JsonElement json, Map<String, Schema> names) {
            return parse(json, names, "");
        }

        private static Schema parse(JsonElement json, Map<String, Schema> names, String namespace) {
            if (json.isJsonPrimitive()) return resolve(json.getAsString(), names, namespace);
            if (json.isJsonArray()) {
                Schema union = new Schema("union");
                for (JsonElement branch : json.getAsJsonArray()) union.children.add(parse(branch, names, namespace));
                return union;
            }
            if (!json.isJsonObject()) throw new IllegalArgumentException("Invalid Avro schema");
            JsonObject object = json.getAsJsonObject();
            JsonElement typeJson = object.get("type");
            if (typeJson == null) throw new IllegalArgumentException("Avro schema has no type");
            if (!typeJson.isJsonPrimitive()) return parse(typeJson, names, namespace);

            String type = typeJson.getAsString();
            switch (type) {
                case "record", "error", "enum", "fixed" -> {
                    String name = object.get("name").getAsString();
                    if (!name.contains(".")) {
                        String ownNamespace = object.has("namespace") && object.get("namespace").isJsonPrimitive()
                            ? object.get("namespace").getAsString() : namespace;
                        if (!ownNamespace.isEmpty()) name = ownNamespace + "." + name;
                    }
                    String childNamespace = name.contains(".") ? name.substring(0, name.lastIndexOf('.')) : "";
                    Schema schema = new Schema(type.equals("error") ? "record" : type);
                    names.put(name, schema);
                    if (type.equals("enum")) {
                        for (JsonElement symbol : object.getAsJsonArray("symbols")) schema.symbols.add(symbol.getAsString());
                    } else if (type.equals("fixed")) {
                        schema.size = object.get("size").getAsInt();
                        schema.readDecimal(object);
                    } else {
                        for (JsonElement element : object.getAsJsonArray("fields")) {
                            JsonObject field = element.getAsJsonObject();
                            schema.symbols.add(field.get("name").getAsString());
                            schema.children.add(parse(field.get("type"), names, childNamespace));
                        }
                    }
                    return schema;
                }
                case "array", "map" -> {
                    Schema schema = new Schema(type);
                    schema.children.add(parse(object.get(type.equals("array") ? "items" : "values"), names, namespace));
                    return schema;
                }
                default -> {
                    Schema schema = resolve(type, names, namespace);
                    if (type.equals("bytes")) schema.readDecimal(object);
                    return schema;
                }
            }
        }

        private static Schema resolve(String type, Map<String, Schema> names, String namespace) {
            switch (type) {
                case "null", "boolean", "int", "long", "float", "double", "bytes", "string" -> {
                    return new Schema(type);
                }
                default -> {
                    Schema named = type.contains(".") || namespace.isEmpty() ? null : names.get(namespace + "." + type);
                    if (named == null) named = names.get(type);
                    if (named == null) throw new IllegalArgumentException("Unknown Avro type: " + type);
                    return named;
                }
            }
        }

        private void readDecimal(JsonObject object) {
            if (object.has("logicalType") && "decimal".equals(object.get("logicalType").getAsString())) {
                decimalScale = object.has("scale") ? object.get("scale").getAsInt() : 0;
            }
        }
    }
}

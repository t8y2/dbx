package com.dbx.agent;

import java.util.List;
import java.util.Map;
import java.math.BigDecimal;
import java.math.BigInteger;

/** Conservative decoded payload accounting shared by paged JDBC readers. */
final class QueryPageBudget {
    private QueryPageBudget() {}

    static long add(long total, long additional) {
        return additional > Long.MAX_VALUE - total ? Long.MAX_VALUE : total + additional;
    }

    static long rowBytes(List<?> row) {
        long total = 24;
        for (Object value : row) total = add(total, valueBytes(value));
        return total;
    }

    static long valueBytes(Object value) {
        long payload = 0;
        if (value instanceof String text) {
            payload = 6L * text.length();
        } else if (value instanceof BigDecimal || value instanceof BigInteger) {
            payload = Math.max(128, 6L * value.toString().length());
        } else if (value instanceof SpatialValue spatial) {
            return add(valueBytes(spatial.getWkt()), valueBytes(spatial.getSrid()));
        } else if (value instanceof List<?> values) {
            payload = rowBytes(values);
        } else if (value instanceof Map<?, ?> values) {
            payload = 24;
            for (Map.Entry<?, ?> entry : values.entrySet()) {
                payload = add(payload, add(24, 6L * String.valueOf(entry.getKey()).length()));
                payload = add(payload, valueBytes(entry.getValue()));
            }
        } else if (value != null) {
            payload = value instanceof Number || value instanceof Boolean ? 128 : 6L * value.toString().length();
        }
        return add(24, payload);
    }
}

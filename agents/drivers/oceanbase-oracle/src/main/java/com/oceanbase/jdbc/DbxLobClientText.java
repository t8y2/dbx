package com.oceanbase.jdbc;

/** Read-only access to character LOB content already materialized by Connector/J; never contacts the server. */
public final class DbxLobClientText {
    private DbxLobClientText() {}

    public static String materializedText(Object value) {
        if (value instanceof Clob clob && clob.charData != null) return clob.charData;
        return null;
    }
}

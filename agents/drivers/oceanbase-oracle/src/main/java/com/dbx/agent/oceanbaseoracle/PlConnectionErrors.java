package com.dbx.agent.oceanbaseoracle;

final class PlConnectionErrors {
    private PlConnectionErrors() {}

    static boolean unsafeConnection(Throwable failure) {
        return failure instanceof java.sql.SQLTimeoutException || failure instanceof java.sql.SQLRecoverableException
            || failure instanceof java.sql.SQLNonTransientConnectionException
            || failure instanceof java.sql.SQLException sql && Math.abs(sql.getErrorCode()) == 1013
            || connectionFailure(failure);
    }

    static boolean connectionFailure(Throwable failure) {
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (cause instanceof java.sql.SQLRecoverableException || cause instanceof java.sql.SQLNonTransientConnectionException) return true;
            if (cause instanceof java.sql.SQLException sql) for (java.sql.SQLException next = sql; next != null; next = next.getNextException()) {
                if (next instanceof java.sql.SQLRecoverableException || next instanceof java.sql.SQLNonTransientConnectionException
                    || next.getSQLState() != null && next.getSQLState().startsWith("08")) return true;
            }
        }
        return false;
    }

}

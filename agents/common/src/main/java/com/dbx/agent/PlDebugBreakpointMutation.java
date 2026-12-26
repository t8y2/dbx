package com.dbx.agent;

import java.util.Map;

public record PlDebugBreakpointMutation(String operationId, String sourceRefId, Long sourceRevision,
                                        Long stopRevision, Integer nativeFrameId, Integer line,
                                        Integer breakpointNumber, String registrationId,
                                        Boolean enabled, Map<String, Object> rules, Source logicalSource) {
    public record Source(String owner, String name, String objectId, String objectType,
                         String source, Integer namespace, String program) {}

    public PlDebugBreakpointMutation(String operationId, String sourceRefId, Long sourceRevision,
                                    Long stopRevision, Integer nativeFrameId, Integer line,
                                    Integer breakpointNumber, String registrationId,
                                    Boolean enabled, Map<String, Object> rules) {
        this(operationId, sourceRefId, sourceRevision, stopRevision, nativeFrameId, line,
             breakpointNumber, registrationId, enabled, rules, null);
    }
}

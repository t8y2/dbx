package main

import (
	"encoding/json"
	"errors"
)

const plRoutineInspectCapability = "pl_routine_inspect_v1"
const plRoutineExecuteCapability = "pl_routine_execute_v2"

// Routine inspection reads the workload connection's dictionary and needs no debugger privileges.
func (s *server) plRoutineInspect(params map[string]json.RawMessage) (map[string]any, error) {
	var target map[string]json.RawMessage
	if err := json.Unmarshal(params["target"], &target); err != nil || target == nil {
		return nil, errors.New("a named routine target is required")
	}
	return s.prepareOrdinaryTarget(target)
}

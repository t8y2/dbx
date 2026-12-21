package main

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
)

type ordinaryRoutineKey struct {
	session   string
	operation string
}

type ordinaryRoutineCall struct {
	context context.Context
	cancel  context.CancelFunc
}

type ordinaryRoutineCalls struct {
	mu     sync.Mutex
	active map[ordinaryRoutineKey]ordinaryRoutineCall
}

func parseOrdinaryRoutineKey(params map[string]json.RawMessage) (ordinaryRoutineKey, error) {
	key := ordinaryRoutineKey{session: stringParam(params, "agentSessionId"), operation: stringParam(params, "routineExecutionId")}
	if key.session == "" || key.operation == "" || len(key.operation) > 128 {
		return key, errors.New("routine execution requires a session and operation identity")
	}
	return key, nil
}

// Intake is ordered by the RPC stream even if the dispatch workers run out of order.
func (calls *ordinaryRoutineCalls) accept(params map[string]json.RawMessage) (func(), error) {
	key, err := parseOrdinaryRoutineKey(params)
	if err != nil {
		return nil, err
	}
	calls.mu.Lock()
	defer calls.mu.Unlock()
	if calls.active == nil {
		calls.active = make(map[ordinaryRoutineKey]ordinaryRoutineCall)
	}
	if _, exists := calls.active[key]; exists {
		return nil, errors.New("routine execution identity is already active")
	}
	ctx, cancel := context.WithCancel(context.Background())
	calls.active[key] = ordinaryRoutineCall{context: ctx, cancel: cancel}
	return func() {
		calls.mu.Lock()
		delete(calls.active, key)
		calls.mu.Unlock()
		cancel()
	}, nil
}

func (calls *ordinaryRoutineCalls) get(key ordinaryRoutineKey) (ordinaryRoutineCall, bool) {
	calls.mu.Lock()
	defer calls.mu.Unlock()
	call, exists := calls.active[key]
	return call, exists
}

func (calls *ordinaryRoutineCalls) cancel(key ordinaryRoutineKey) bool {
	call, exists := calls.get(key)
	if exists {
		call.cancel()
	}
	return exists
}

func (r *runtimeServer) runOrdinaryRoutine(params map[string]json.RawMessage) (any, bool, error) {
	key, err := parseOrdinaryRoutineKey(params)
	if err != nil {
		return nil, false, err
	}
	call, exists := r.routineCalls.get(key)
	if !exists {
		return nil, false, errors.New("routine execution identity was not accepted")
	}
	session, err := r.session(key.session)
	if err != nil {
		return nil, false, err
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if err := call.context.Err(); err != nil {
		return map[string]any{"executionOutcome": "not_started", "executionError": err.Error()}, false, nil
	}
	session.server.sessionSchemas.clear()
	result, err := session.server.plRoutineCall(call.context, params)
	return result, false, err
}

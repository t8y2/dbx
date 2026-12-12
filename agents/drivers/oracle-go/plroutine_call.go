package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func (s *server) plRoutineCall(ctx context.Context, params map[string]json.RawMessage) (result map[string]interface{}, err error) {
	dispatched := false
	defer func() {
		if err != nil {
			outcome := "not_started"
			if dispatched {
				outcome = "unknown"
			}
			result = map[string]interface{}{"executionOutcome": outcome, "executionError": err.Error()}
			if plOrdinaryConnectionFailure(err) || plOrdinaryUnsafeCancellation(err) {
				result["connectionSafety"], result["resourcesReleased"] = "unverified", false
			}
			err = nil
		}
	}()
	if usesOCIProfile(s.params) {
		return nil, errors.New("Structured ordinary routine results require Oracle Thin; OCI keeps its existing ordinary SQL execution path")
	}
	request, err := plDebugDecodeNativeStart(rawObjectParam(params, "target"))
	if err != nil {
		return nil, err
	}
	if request.TargetSignature == nil {
		return nil, errors.New("select a prepared ordinary signature before executing")
	}
	request.MetadataPreparation, _ = request.TargetSignature["metadataPreparation"].(string)
	conn := s.manualConn
	if conn == nil {
		conn = s.statementConn
	}
	if conn == nil {
		db, err := s.requireDB()
		if err != nil {
			return nil, err
		}
		conn, err = db.Conn(ctx)
		if err != nil {
			return nil, err
		}
		defer conn.Close()
	}
	plan, err := plResolveOrdinaryTarget(ctx, conn, request, usesOCIProfile(s.params))
	if err != nil {
		return nil, err
	}
	if err := conn.Raw(func(raw any) error { plan.configureCursorTransport(raw); return nil }); err != nil {
		return nil, err
	}
	block, err := plan.ordinaryBlock()
	if err != nil {
		return nil, err
	}
	call, err := plan.bind(usesOCIProfile(s.params))
	if err != nil {
		return nil, err
	}
	var stmt *sql.Stmt
	if s.manualTx != nil {
		stmt, err = s.manualTx.PrepareContext(ctx, block.SQL)
	} else {
		stmt, err = conn.PrepareContext(ctx, block.SQL)
	}
	if err != nil {
		return nil, err
	}

	defer stmt.Close()
	outputSession := s.statementDBMSOutputSession(conn)
	outputCapture := s.ensureDBMSOutput(ctx, outputSession)
	var capture plDebugNativeCapture
	args := append(call.arguments, plDebugOutArg(false, &capture.Code), plDebugOutArg(false, &capture.Message))
	if err := ctx.Err(); err != nil {
		return nil, &plCallNotStartedError{cause: err}
	}
	dispatched = true
	_, executionErr := stmt.ExecContext(ctx, args...)
	cache := &plDebugResultCache{}
	operations := &plOrdinaryResultOperations{}
	remaining := plDebugTypedResultBytes
	cancellation := plOrdinaryCancellation(executionErr)
	confirmedCancel := cancellation != nil && cancellation.Confirmed
	beforeDispatch := cancellation != nil && cancellation.BeforeDispatch
	operations.captureUnverified = plOrdinaryUnsafeCancellation(executionErr) || plOrdinaryConnectionFailure(executionErr)
	nativeFailure := false
	if code := oracleVendorCode(executionErr); code != nil && *code > 0 && *code != 1013 && !oracleConnectionCode(*code) && cancellation == nil && ctx.Err() == nil && !call.phase.Valid {
		// Oracle returns no OUT binds when the statement itself raises. A phase
		// already received instead identifies a later result-transfer failure.
		nativeFailure = true
		capture.Code = sql.NullInt64{Int64: -int64(*code), Valid: true}
		if *code == 1403 {
			capture.Code.Int64 = 100
		}
	}
	var cursorErr error
	if len(call.ordinaryCursors) > 0 && !nativeFailure && !beforeDispatch && !operations.captureUnverified {
		cursorErr = conn.Raw(func(raw any) error {
			connection, ok := raw.(driver.Conn)
			if !ok {
				return errors.New("original cursor connection is not available")
			}
			return call.captureOrdinaryCursorRows(ctx, defaultMaxRows, executionErr, operations, connection)
		})
		if plOrdinaryConnectionFailure(cursorErr) {
			operations.captureUnverified = true
		}
	}
	for i, lob := range call.lobs {
		if nativeFailure || beforeDispatch || operations.captureUnverified {
			continue
		}
		lob.collect(ctx, nil, remaining)
		remaining -= len(lob.data)
		cleanup, cleanupCancel := context.WithTimeout(context.Background(), 2*time.Second)
		lob.finish(cleanup, nil)
		cleanupCancel()
		if lob.state == "value" || lob.state == "partial" {
			argument := plan.outputs()[i]
			path := "$return"
			if argument.Name != nil {
				path = *argument.Name
			}
			sourceError := lob.sourceError
			if lob.err != nil && !errors.Is(lob.err, errPLDebugLobBudget) {
				sourceError = lob.err.Error()
			}
			ref, err := cache.retainWithState(lob.data, lob.binary, path, lob.state == "value", sourceError)
			if err != nil {
				lob.state, lob.err = "error", err
			} else {
				lob.reference = ref
				lob.data = nil
				if ref["complete"] != true {
					lob.state = "partial"
				}
			}
		}
	}
	result = call.result(capture, executionErr)
	if nativeFailure {
		result = plan.unread("unavailable")
		result["executionOutcome"], result["executionStage"] = "failed", "unknown"
	}
	if beforeDispatch {
		result["executionOutcome"] = "not_started"
	}
	if confirmedCancel && result["executionOutcome"] != "succeeded" {
		result["executionOutcome"] = "cancelled"
	}
	if closeErr := stmt.Close(); closeErr != nil {
		operations.captureUnverified = true
		result["releaseError"] = closeErr.Error()
	}
	if executionErr != nil {
		if result["executionOutcome"] == "succeeded" {
			result["resultError"] = executionErr.Error()
		} else {
			result["executionError"] = executionErr.Error()
		}
	}
	result["businessCode"], result["businessError"] = plDebugNativeInteger(capture.Code), plDebugNativeString(capture.Message)
	if result["executionOutcome"] == "succeeded" {
		result["businessCode"], result["businessError"] = int64(0), nil
	}
	if cursorErr != nil {
		result["resultError"] = cursorErr.Error()
	}
	messages := []queryMessage{}
	if !operations.captureUnverified {
		cleanup, cleanupCancel := context.WithTimeout(context.Background(), 2*time.Second)
		messages = s.finishStatementDBMSOutput(cleanup, outputSession, outputCapture, block.SQL)
		cleanupCancel()
	}
	lines := []string{}
	for _, message := range messages {
		lines = append(lines, message.Message)
	}
	result["output"] = strings.Join(lines, "\n")
	s.dbmsOutput.mu.Lock()
	result["outputComplete"] = !operations.captureUnverified && outputCapture != nil && !outputCapture.needsReset
	s.dbmsOutput.mu.Unlock()
	if result["outputComplete"] != true {
		result["outputError"] = "DBMS_OUTPUT capture is incomplete or unavailable"
	}
	if operations.captureUnverified {
		result["resultError"] = "Result resource release could not be confirmed"
		result["connectionSafety"] = "unverified"
	}
	result["resultData"] = append(cache.snapshotData(), operations.rows...)
	result["executionStopped"] = result["executionOutcome"] == "succeeded" || result["executionOutcome"] == "failed" || result["executionOutcome"] == "cancelled" || result["executionOutcome"] == "not_started"
	result["resourcesReleased"] = !operations.captureUnverified
	return result, nil
}

func rawObjectParam(params map[string]json.RawMessage, key string) map[string]json.RawMessage {
	var object map[string]json.RawMessage
	_ = json.Unmarshal(params[key], &object)
	return object
}

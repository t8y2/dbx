package main

import (
	"encoding/json"
	"io"
	"testing"
	"time"
)

func TestRoutineCancelBeforeDispatchWorkerKeepsOtherOperationsAlive(t *testing.T) {
	runtime := newRuntimeServer()
	session := &agentSession{server: newServer()}
	runtime.sessions["original"] = session
	other, err := runtime.routineCalls.accept(ordinaryTestParams(t, "original", "unrelated"))
	if err != nil {
		t.Fatal(err)
	}
	defer other()

	session.mu.Lock()
	locked := true
	defer func() {
		if locked {
			session.mu.Unlock()
		}
	}()
	input, writer := io.Pipe()
	output, receiver := io.Pipe()
	defer writer.Close()
	defer output.Close()
	go func() {
		defer receiver.Close()
		runOracleAgent(input, receiver, io.Discard, runtime)
	}()
	replies := make(chan map[string]any, 4)
	go func() {
		decoder := json.NewDecoder(output)
		for {
			var reply map[string]any
			if decoder.Decode(&reply) != nil {
				return
			}
			replies <- reply
		}
	}()
	next := func() map[string]any {
		select {
		case reply := <-replies:
			return reply
		case <-time.After(3 * time.Second):
			t.Fatal("routine RPC reply deadline")
			return nil
		}
	}
	if next()["ready"] != true {
		t.Fatal("Agent was not ready")
	}
	if _, err := io.WriteString(writer,
		`{"id":1,"method":"pl_routine_execute","params":{"agentSessionId":"original","routineExecutionId":"call","target":{"objectName":"P","objectType":"PROCEDURE"}}}`+"\n"+
			`{"id":2,"method":"pl_routine_cancel","params":{"agentSessionId":"original","routineExecutionId":"call"}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	ack := next()
	if ack["id"] != float64(2) || ack["result"].(map[string]any)["requested"] != true {
		t.Fatalf("routine cancel reply = %#v", ack)
	}
	session.mu.Unlock()
	locked = false
	cancelled := next()
	if cancelled["id"] != float64(1) || cancelled["result"].(map[string]any)["executionOutcome"] != "not_started" {
		t.Fatalf("runtime dispatched a cancelled routine = %#v", cancelled)
	}
	unrelated, _ := runtime.routineCalls.get(ordinaryRoutineKey{"original", "unrelated"})
	if unrelated.context.Err() != nil {
		t.Fatal("cancel reached another operation in the original session")
	}
}

func TestRoutineCancelAfterStartUsesOnlyOriginalIdentity(t *testing.T) {
	runtime := newRuntimeServer()
	finish, err := runtime.routineCalls.accept(ordinaryTestParams(t, "original", "call"))
	if err != nil {
		t.Fatal(err)
	}
	defer finish()
	key := ordinaryRoutineKey{"original", "call"}
	operation, _ := runtime.routineCalls.get(key)
	if runtime.routineCalls.cancel(ordinaryRoutineKey{"other", "call"}) || operation.context.Err() != nil {
		t.Fatal("another logical session cancelled the running operation")
	}
	if !runtime.routineCalls.cancel(key) || operation.context.Err() == nil {
		t.Fatal("the operation context did not receive its scoped cancel")
	}
}

func ordinaryTestParams(t *testing.T, session, operation string) map[string]json.RawMessage {
	raw, err := json.Marshal(map[string]string{"agentSessionId": session, "routineExecutionId": operation})
	if err != nil {
		t.Fatal(err)
	}
	var params map[string]json.RawMessage
	if err := json.Unmarshal(raw, &params); err != nil {
		t.Fatal(err)
	}
	return params
}

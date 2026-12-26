package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestPLDebugNativeCalleeSourceSnapshotAndStaleConsumers(t *testing.T) {
	c := plDebugTargetFixture()
	c.objects = [][]driver.Value{{"201", "PROCEDURE"}}
	c.sourceRows = [][]driver.Value{{"201", "VALID", "2026-11-06 00:00:00", int64(1), "PROCEDURE CALLEE(P_N NUMBER) IS\n"}, {"201", "VALID", "2026-11-06 00:00:00", int64(2), " L_N NUMBER; BEGIN L_N := P_N + 1; END;\n"}}
	db := sql.OpenDB(c)
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	e := &plDebugNativeEntry{server: &server{plConnection: conn}, request: plDebugNativeStart{OperationID: "callee-source", ObjectType: "ANONYMOUS"}}
	owner, name, ns, lib, line := "OWNER", "CALLEE", int64(1), int64(7), int64(2)
	stack := func(revision int64) plDebugNativeStack {
		return plDebugNativeStack{MappingState: "verified", StopRevision: revision, Frames: []plDebugNativeStackFrame{{IdentityState: "native", plDebugNativeStackRecord: plDebugNativeStackRecord{NativeFrameID: 2, Owner: &owner, Program: &name, Namespace: &ns, LibUnitType: &lib, Line: &line}}, {FrameIndex: 1, IdentityState: "native", plDebugNativeStackRecord: plDebugNativeStackRecord{NativeFrameID: 1, Owner: &owner, Program: &name, Namespace: &ns, LibUnitType: &lib, Line: &line}}}}
	}
	first := stack(3)
	e.resolveNativeNamedSources(context.Background(), &first)
	if first.Frames[0].SourceState != "resolved" || first.Frames[0].RoutineIdentity == nil || first.Frames[0].RoutineIdentity.EvidenceKind != "source_declaration" || first.Frames[0].SourceRef.ID == first.Frames[1].SourceRef.ID {
		t.Fatalf("callee did not get its own source identity: %+v", first)
	}
	ref := first.Frames[0].SourceRef
	if err = e.checkNativeSourceRefVersion(context.Background(), ref); err != nil {
		t.Fatal(err)
	}
	e.nativeStack = &first
	c.sourceRows[1][4] = " L_N NUMBER; BEGIN L_N := P_N + 2; END;\n"
	changed := stack(3)
	e.resolveNativeNamedSources(context.Background(), &changed)
	if changed.Frames[0].SourceState != "stale" || changed.Frames[0].SourceRef.ID != ref.ID || changed.Frames[0].SourceRef.Source != ref.Source {
		t.Fatal("same stop silently replaced source")
	}
	if err = e.checkNativeSourceRefVersion(context.Background(), ref); err == nil {
		t.Fatal("stale breakpoint source was accepted")
	}
	names, msg := e.nativeVariableNames(context.Background(), 0, 2, 3, nil)
	if len(names) != 0 || msg == "" {
		t.Fatal("variable discovery used changed dictionary source")
	}
	e.nativeStack = &changed
	next := stack(4)
	e.resolveNativeNamedSources(context.Background(), &next)
	if next.Frames[0].SourceState != "resolved" || next.Frames[0].SourceRef.ID == ref.ID || !strings.Contains(next.Frames[0].SourceRef.Source, "+ 2") {
		t.Fatal("different stop reused the old reference")
	}
}

func TestPLDebugNativeCalleeBreakpointStaleAdmissionKeepsCleanup(t *testing.T) {
	for _, metadataFailure := range []bool{false, true} {
		t.Run(fmt.Sprint(metadataFailure), func(t *testing.T) {
			metadata := plDebugTargetFixture()
			metadata.objects = [][]driver.Value{{"201", "PROCEDURE"}}
			metadata.sourceRows = [][]driver.Value{{"201", "VALID", "2026-11-06 00:00:00", int64(1), "PROCEDURE CALLEE IS BEGIN NULL; END;\n"}}
			owner, name, ns, lib, line := "OWNER", "CALLEE", int64(1), int64(7), int64(1)
			integer := func(v int64) sql.NullInt64 { return sql.NullInt64{Int64: v, Valid: true} }
			record := plDebugNativeStackRecord{NativeFrameID: 1, Owner: &owner, Program: &name, Namespace: &ns, LibUnitType: &lib, Line: &line, NamespaceKind: "toplevel_or_spec"}
			payload, _ := json.Marshal([]plDebugNativeStackRecord{record})
			engine := &plDebugManagerTestEngine{targetStarted: make(chan struct{}), targetRelease: make(chan struct{})}
			controller := &plDebugBreakpointTestConnector{plDebugManagerTestConnector: plDebugManagerTestConnector{engine: engine}, payload: string(payload), complete: 1, stops: []plDebugNativeStop{{Result: integer(0), Line: integer(line), Terminated: integer(0), Reason: integer(plDebugReasonException), StackDepth: integer(1), Namespace: integer(ns), Program: sql.NullString{String: name, Valid: true}, Owner: sql.NullString{String: owner, Valid: true}, LibUnitType: integer(lib)}}}
			first := &plDebugNamedSourceTestConnector{native: controller, metadata: metadata}
			controller.setIdentity = []interface{}{ns, owner, name, nil}
			second := &plDebugManagerTestConnector{engine: engine, base: plDebugCaptureTestConnector{complete: 1}}
			r := plDebugPairTestRuntime(first, second)
			if result := plDebugManagerRPC(t, r, "open_session", map[string]interface{}{"agentSessionId": "a"}); result.Error != nil {
				t.Fatal(result.Error)
			}
			started := plDebugManagerSnapshot(t, plDebugManagerRPC(t, r, "pl_debug_start", map[string]interface{}{"agentSessionId": "a", "operationId": "callee-bp", "objectType": "ANONYMOUS", "source": "BEGIN CALLEE; END;"}))
			t.Cleanup(func() { plDebugManagerRPC(t, r, "pl_debug_close", map[string]interface{}{"debugId": "callee-bp"}) })
			if started["entryState"] == "reached" {
				t.Fatal("callee was mistaken for the root launch")
			}
			e := r.plNativeEntries["callee-bp"]
			plDebugManagerSnapshot(t, plDebugManagerRPC(t, r, "pl_debug_get_stack", map[string]interface{}{"debugId": "callee-bp"}))
			if e == nil || e.nativeStack == nil {
				t.Fatalf("native source unavailable: %+v", started)
			}
			source := e.nativeStack.Frames[0].SourceRef
			if source == nil {
				t.Fatal("callee source missing")
			}
			controller.payloadFor = func(context.Context, bool) (string, error) {
				items := []plDebugNativeBreakpoint{}
				if controller.sets > 0 && controller.deletes == 0 {
					items = append(items, plDebugNativeBreakpoint{ID: 77, Owner: &owner, Name: &name, Line: &line, LocalActive: controller.toggles == 0 || controller.toggleEnabled})
				}
				raw, err := json.Marshal(items)
				return string(raw), err
			}
			create := func(id string) response {
				return plDebugManagerRPC(t, r, "pl_debug_set_breakpoints", map[string]interface{}{"debugId": "callee-bp", "operationId": id, "sourceRefId": source.ID, "sourceRevision": source.SourceRevision, "stopRevision": source.StopRevision, "nativeFrameId": source.NativeFrameID, "line": 1})
			}
			logical := plDebugLogicalBreakpointSource{Owner: owner, Name: name, ObjectID: "201", ObjectType: "PROCEDURE", Source: source.Source, Namespace: ns, Program: name}
			restore := func(id string) response {
				return plDebugManagerRPC(t, r, "pl_debug_set_breakpoints", map[string]interface{}{"debugId": "callee-bp", "operationId": id, "logicalSource": logical, "stopRevision": e.stopRevision, "line": 1})
			}
			created := plDebugManagerSnapshot(t, restore("callee-create"))
			if created["ok"] != true {
				t.Fatal("exact callee source did not create breakpoint")
			}
			if metadataFailure {
				metadata.queryError = errors.New("source metadata denied")
				controller.controlStops = append(controller.controlStops, plDebugNativeStop{Result: integer(0), Terminated: integer(0), Reason: integer(plDebugReasonBreakpoint), Breakpoint: integer(99), StackDepth: integer(1), Line: integer(1), Namespace: integer(ns)})
				result := plDebugManagerRPC(t, r, "pl_debug_resume_ignore_breakpoints", map[string]interface{}{"debugId": "callee-bp"})
				if result.Error == nil || controller.toggles != 1 || controller.toggleEnabled || e.state != "unknown" {
					t.Fatal("metadata failure was generalized to confirmed stale/paused")
				}
				return
			}
			metadata.sourceRows[0][4] = "PROCEDURE CALLEE IS BEGIN NULL; NULL; END;\n"
			if result := restore("callee-stale-restore"); result.Error == nil || controller.sets != 1 {
				t.Fatal("changed logical source dispatched breakpoint creation")
			}
			if result := create("callee-stale-create"); result.Error == nil || controller.sets != 1 {
				t.Fatal("changed source dispatched breakpoint creation")
			}
			owned := e.ownedBreakpoints[77]
			owned.Rules.IgnoreCount = 2
			e.ownedBreakpoints[77] = owned
			controller.controlStops = append(controller.controlStops, plDebugNativeStop{Result: integer(0), Reason: integer(plDebugReasonBreakpoint), Breakpoint: integer(77), StackDepth: integer(1), Line: integer(1), Namespace: integer(ns)})
			controls := engine.controls
			plDebugManagerSnapshot(t, plDebugManagerRPC(t, r, "pl_debug_resume", map[string]interface{}{"debugId": "callee-bp"}))
			if engine.controls != controls+1 || len(e.ruleEvents) == 0 || e.ownedBreakpoints[77].Hits != 0 {
				t.Fatal("stale source applied rules or automatically continued")
			}
			modify := func(id, method string, enabled bool) response {
				return plDebugManagerRPC(t, r, method, map[string]interface{}{"debugId": "callee-bp", "operationId": id, "stopRevision": e.stopRevision, "breakpointNumber": int64(77), "registrationId": "callee-create", "enabled": enabled})
			}
			if result := modify("callee-stale-enable", "pl_debug_set_breakpoint_enabled", true); result.Error == nil || controller.toggles != 0 {
				t.Fatal("changed source enabled breakpoint")
			}
			pause := plDebugNativeStop{Result: integer(0), Terminated: integer(0), Reason: integer(plDebugReasonBreakpoint), Breakpoint: integer(99), StackDepth: integer(1), Line: integer(1), Namespace: integer(ns)}
			controller.controlStops = append(controller.controlStops, pause)
			if result := plDebugManagerRPC(t, r, "pl_debug_resume_ignore_breakpoints", map[string]interface{}{"debugId": "callee-bp"}); result.Error != nil || result.Result.(map[string]interface{})["runToEndIncomplete"] != true || controller.toggles != 1 || controller.toggleEnabled {
				t.Fatalf("run to end restored a stale breakpoint: error=%v toggles=%d enabled=%v", result.Error, controller.toggles, controller.toggleEnabled)
			}
			plDebugManagerSnapshot(t, modify("callee-disable", "pl_debug_set_breakpoint_enabled", false))
			plDebugManagerSnapshot(t, modify("callee-delete", "pl_debug_delete_breakpoints", false))
			if controller.deletes != 1 || len(e.ownedBreakpoints) != 0 {
				t.Fatal("stale source blocked owned breakpoint cleanup")
			}
		})
	}
}

func TestPLDebugNativeCalleeIdentityRejectsConflicts(t *testing.T) {
	owner, name, ns, lib := "OWNER", "CALLEE", int64(1), int64(7)
	frame := plDebugNativeStackFrame{plDebugNativeStackRecord: plDebugNativeStackRecord{Owner: &owner, Program: &name, Namespace: &ns, LibUnitType: &lib}}
	source := plDebugNativeSource{Owner: owner, Name: name, ObjectType: "PROCEDURE"}
	if !plDebugNativeFrameSourceCompatible(frame, source) {
		t.Fatal("exact native identity rejected")
	}
	for _, scenario := range []string{"owner", "name", "type", "namespace", "libunit", "remote", "missing_libunit"} {
		f, s := frame, source
		other := "OTHER"
		bad := int64(99)
		switch scenario {
		case "owner":
			s.Owner = other
		case "name":
			s.Name = other
		case "type":
			s.ObjectType = "FUNCTION"
		case "namespace":
			f.Namespace = &bad
		case "libunit":
			f.LibUnitType = &bad
		case "remote":
			f.DBLink = &other
		case "missing_libunit":
			f.LibUnitType = nil
		}
		if plDebugNativeFrameSourceCompatible(f, s) {
			t.Fatalf("accepted %s conflict", scenario)
		}
	}
}

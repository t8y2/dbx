package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"sort"
)

func (e *plDebugNativeEntry) changeNativeOwnedBreakpoint(ctx context.Context, owned plDebugNativeOwnedBreakpoint, before []plDebugNativeBreakpoint, enabled, deleting bool) (sql.NullInt64, error) {
	matched := false
	for _, current := range before {
		if current.ID == owned.Native.ID {
			matched = reflect.DeepEqual(current, owned.Native)
		}
	}
	e.mu.Lock()
	registered, exists := e.ownedBreakpoints[owned.Native.ID]
	e.mu.Unlock()
	if !matched || !exists || registered.RegistrationID != owned.RegistrationID || !reflect.DeepEqual(registered.Native, owned.Native) {
		return sql.NullInt64{}, errors.New("the owned native breakpoint changed before modification")
	}
	if err := e.nativeEntryCallAllowed(ctx); err != nil {
		return sql.NullInt64{}, err
	}
	var code sql.NullInt64
	var err error
	if deleting {
		code, err = plDebugNativeDeleteBreakpoint(ctx, e.server.plConnection, usesOCIProfile(e.server.params), owned.Native.ID)
	} else {
		code, err = plDebugNativeToggleBreakpoint(ctx, e.server.plConnection, usesOCIProfile(e.server.params), owned.Native.ID, enabled)
	}
	if err != nil {
		return code, fmt.Errorf("native breakpoint mutation: %w", err)
	}
	if !code.Valid || code.Int64 != 0 {
		return code, nil
	}
	after, err := e.readNativeBreakpointInventory(ctx)
	if err != nil {
		return code, fmt.Errorf("native breakpoint readback: %w", err)
	}
	var updated *plDebugNativeBreakpoint
	for _, current := range after {
		if current.ID != owned.Native.ID {
			continue
		}
		if deleting {
			return code, errors.New("deleted native breakpoint is still present; do not replay")
		}
		identity := current
		identity.Status, identity.LocalActive = owned.Native.Status, owned.Native.LocalActive
		if !reflect.DeepEqual(identity, owned.Native) || current.LocalActive != enabled {
			return code, errors.New("native breakpoint toggle readback does not match the owned record; do not replay")
		}
		copy := current
		updated = &copy
	}
	if !deleting && updated == nil {
		return code, errors.New("toggled native breakpoint is absent; do not replay")
	}
	remaining := make([]plDebugNativeBreakpoint, 0, len(before))
	for _, current := range before {
		if current.ID != owned.Native.ID {
			remaining = append(remaining, current)
		} else if updated != nil {
			remaining = append(remaining, *updated)
		}
	}
	if !reflect.DeepEqual(remaining, after) {
		return code, errors.New("native breakpoint modification changed unrelated inventory records")
	}
	e.mu.Lock()
	if deleting {
		delete(e.ownedBreakpoints, owned.Native.ID)
	} else {
		owned.Native = *updated
		e.ownedBreakpoints[owned.Native.ID] = owned
	}
	e.mu.Unlock()
	return code, nil
}

func (e *plDebugNativeEntry) runNativeToEnd(p *plDebugSession) (map[string]interface{}, error) {
	ctx := p.nativeContext
	e.mu.Lock()
	armed := []int64{}
	for number, owned := range e.ownedBreakpoints {
		if owned.Native.LocalActive {
			armed = append(armed, number)
		}
	}
	e.mu.Unlock()
	sort.Slice(armed, func(i, j int) bool { return armed[i] < armed[j] })
	disabled := make([]plDebugNativeOwnedBreakpoint, 0, len(armed))
	for _, number := range armed {
		e.mu.Lock()
		owned := e.ownedBreakpoints[number]
		e.mu.Unlock()
		before, err := e.readNativeBreakpointInventory(ctx)
		if err != nil {
			return nil, fmt.Errorf("run to end breakpoint inventory: %w", err)
		}
		code, err := e.changeNativeOwnedBreakpoint(ctx, owned, before, false, false)
		if err != nil {
			return nil, fmt.Errorf("run to end breakpoint disable: %w", err)
		}
		if !code.Valid || code.Int64 != 0 {
			return nil, errors.New("native breakpoint could not be disabled for run to end")
		}
		e.mu.Lock()
		disabled = append(disabled, e.ownedBreakpoints[number])
		e.mu.Unlock()
	}
	result, err := p.runToTermination()
	if err != nil || p.nativeStop == nil || plDebugNativeStopState(*p.nativeStop) != "paused" {
		return result, err
	}
	if err := e.nativeEntryCallAllowed(ctx); err != nil {
		return result, err
	}
	if len(disabled) != 0 && e.namedPlan != nil {
		if changed, err := e.checkNativeTargetVersion(ctx, "run to end breakpoint restore"); err != nil {
			if !changed {
				return nil, err
			}
			result["runToEndIncomplete"], result["message"] = true, err.Error()+"; original breakpoints remain disabled"
			return result, nil
		}
	}
	for _, owned := range disabled {
		if err := e.checkNativeSourceRefVersion(ctx, &owned.Source); err != nil {
			if !errors.Is(err, errPLDebugNativeSourceStale) {
				return nil, err
			}
			result["runToEndIncomplete"], result["message"] = true, err.Error()+"; original breakpoints remain disabled"
			e.recordNativeRuleEvent(owned.Native.ID, "", result["message"].(string))
			return result, nil
		}
	}
	for _, owned := range disabled {
		before, err := e.readNativeBreakpointInventory(ctx)
		if err != nil {
			return nil, err
		}
		code, err := e.changeNativeOwnedBreakpoint(ctx, owned, before, true, false)
		if err != nil {
			return nil, err
		}
		if !code.Valid || code.Int64 != 0 {
			return nil, errors.New("native breakpoint could not be restored after run to end")
		}
	}
	return result, nil
}

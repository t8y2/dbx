package main

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

type plDebugLogicalBreakpointSource struct {
	Owner      string `json:"owner"`
	Name       string `json:"name"`
	ObjectID   string `json:"objectId"`
	ObjectType string `json:"objectType"`
	Source     string `json:"source"`
	Namespace  int64  `json:"namespace"`
	Program    string `json:"program"`
}

func plDebugLoadLogicalBreakpointSource(ctx context.Context, conn *sql.Conn, expected *plDebugLogicalBreakpointSource, id string, stop int64) (*plDebugNativeSourceRef, error) {
	if expected == nil || expected.Owner == "" || expected.Name == "" || expected.ObjectID == "" || expected.Source == "" {
		return nil, errors.New("incomplete logical breakpoint source")
	}
	namespace := int64(plDebugNativeNamespaceTopLevel)
	switch expected.ObjectType {
	case "PROCEDURE", "FUNCTION":
		if expected.Program != "" && expected.Program != expected.Name {
			return nil, errors.New("logical program does not match its source")
		}
	case "PACKAGE BODY":
		namespace = plDebugNativeNamespacePackageBody
		if expected.Program != "" && expected.Program != expected.Name && !strings.HasPrefix(expected.Program, expected.Name+".") {
			return nil, errors.New("logical package program does not match its source")
		}
	default:
		return nil, errors.New("unsupported logical breakpoint source kind")
	}
	if expected.Namespace != namespace {
		return nil, errors.New("logical breakpoint namespace does not match its source")
	}
	budget := &plDebugNativeSourceBudget{bytes: 1048576, lines: 8192}
	source, err := plDebugLoadNativeSourceBounded(ctx, conn, plDebugNativeCandidate{Schema: expected.Owner, ObjectName: expected.Name, ObjectType: expected.ObjectType, ObjectID: expected.ObjectID}, budget)
	if err != nil {
		if errors.Is(err, errPLDebugNativeSourceStale) {
			return nil, errors.New("logical breakpoint source changed; confirm its location again")
		}
		return nil, err
	}
	var text strings.Builder
	for _, line := range source.Lines {
		text.WriteString(line.Text)
	}
	if source.State != "candidate" || source.Status == nil || *source.Status != "VALID" || source.ObjectID != expected.ObjectID || text.String() != expected.Source {
		return nil, errors.New("logical breakpoint source changed; confirm its location again")
	}
	var spec *plDebugNativeSource
	if expected.ObjectType == "PACKAGE BODY" {
		// The specification has its own object identity, read through the existing package path.
		specID, count := "", 0
		err := plDebugNativeRows(ctx, conn, `SELECT TO_CHAR(OBJECT_ID, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''') FROM SYS.ALL_OBJECTS WHERE OWNER = :1 AND OBJECT_NAME = :2 AND OBJECT_TYPE = 'PACKAGE'`, []interface{}{source.Owner, source.Name}, func(rows *sql.Rows) error {
			count++
			return rows.Scan(&specID)
		})
		if err != nil {
			return nil, err
		}
		if count != 1 || specID == "" {
			return nil, errors.New("package specification identity is unavailable")
		}
		loaded, err := plDebugLoadNativeSourceBounded(ctx, conn, plDebugNativeCandidate{Schema: source.Owner, ObjectName: source.Name, ObjectType: "PACKAGE", ObjectID: specID}, budget)
		if err != nil {
			return nil, err
		}
		if loaded.State != "candidate" || loaded.Status == nil || *loaded.Status != "VALID" {
			return nil, errors.New("package specification is unavailable")
		}
		spec = &loaded
	}
	return &plDebugNativeSourceRef{ID: id, SourceRevision: 1, StopRevision: stop, LineBasis: "all_source", IdentityState: "dictionary", EvidenceKind: "dictionary", ObjectType: source.ObjectType, Source: text.String(), Owner: &source.Owner, Name: &source.Name, ObjectID: &source.ObjectID, Namespace: &namespace, snapshot: &source, signatureSnapshot: spec, stale: new(bool)}, nil
}

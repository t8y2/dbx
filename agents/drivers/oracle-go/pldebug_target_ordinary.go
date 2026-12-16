package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
)

func (s *server) prepareOrdinaryTarget(params map[string]json.RawMessage) (map[string]interface{}, error) {
	if usesOCIProfile(s.params) {
		return nil, errors.New("Structured ordinary routine results require Oracle Thin; OCI keeps its existing ordinary SQL execution path")
	}
	request, err := plDebugDecodeNativeStart(params)
	if err != nil {
		return nil, err
	}
	if s.db == nil {
		return nil, errors.New("ordinary routine preparation requires a connected metadata session")
	}
	ctx, release := s.beginStatementContext()
	defer release()
	ctx, cancel := context.WithTimeout(ctx, plDebugCallTimeout)
	defer cancel()
	conn := s.manualConn
	if conn == nil {
		conn, err = s.db.Conn(ctx)
		if err != nil {
			return nil, err
		}
		defer conn.Close()
	}
	return plPrepareOrdinaryTarget(ctx, conn, request, usesOCIProfile(s.params))
}

func plPrepareOrdinaryTarget(ctx context.Context, conn *sql.Conn, request plDebugNativeStart, oci bool) (map[string]interface{}, error) {
	request.MetadataPreparation = "scalar"
	owner, candidates, err := plDebugLoadNativeTargets(ctx, conn, request)
	if err != nil {
		return nil, err
	}
	previews := make([]map[string]interface{}, 0, len(candidates))
	for _, candidate := range candidates {
		preview := candidate.preview()
		signature, err := plOrdinaryTargetSignature(ctx, conn, candidate, oci)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			preview["parameterTransport"], preview["metadataPreparationState"], preview["message"] = "not_implemented", "error", err.Error()
			if code := oracleVendorCode(err); code != nil {
				preview["vendorCode"] = *code
			}
			previews = append(previews, preview)
			continue
		}
		preview["signature"], preview["parameterTransport"] = signature, "implemented"
		delete(preview, "message")
		if _, err := plNativeTypedCursorTransport(signature); err != nil {
			var missing plDebugNativeMissingAdapter
			if !errors.As(err, &missing) {
				return nil, err
			}
			preview["parameterTransport"], preview["message"] = "not_implemented", err.Error()
		}
		previews = append(previews, preview)
	}
	state := "available"
	if len(candidates) == 0 {
		state = "not_visible"
	}
	return map[string]interface{}{"schema": owner, "state": state, "candidates": previews}, nil
}

// Named execution binds root OUT/return cursors directly; the typed codec
// remains responsible for every other root and nested type.
func plNativeTypedCursorTransport(signature plDebugNativeTypedSignature) ([]plDebugNativeTypeNode, error) {
	arguments := make([]plDebugNativeArgument, 0, len(signature.Arguments))
	for _, argument := range signature.Arguments {
		if argument.Level == 0 && signature.NoArgumentPlaceholder == nil && argument.Type == "REF CURSOR" {
			if !plOrdinaryCursorOutput(argument) {
				return nil, plDebugNativeMissingAdapter{errors.New("IN and IN OUT REF CURSOR parameters are not supported")}
			}
			continue
		}
		arguments = append(arguments, argument)
	}
	signature.Arguments = arguments
	return plDebugNativeTypedTransport(signature)
}

func plOrdinaryCursorOutput(argument plDebugNativeArgument) bool {
	if argument.Position == 0 {
		argument.Position = 1
	}
	return argument.cursorOutput()
}

func plOrdinaryTargetSignature(ctx context.Context, conn *sql.Conn, candidate plDebugNativeCandidate, oci bool) (plDebugNativeTypedSignature, error) {
	loader := plDebugNativeTypeLoader{ctx: ctx, conn: conn, oci: oci}
	return plDebugBuildNativeTypedSignatureMode(&loader, candidate, true, true)
}

// Resolve on the already-owned execution connection, immediately before dispatch.
func plResolveOrdinaryTarget(ctx context.Context, conn *sql.Conn, request plDebugNativeStart, oci bool) (*plDebugNativePlan, error) {
	if request.MetadataPreparation != "type_only" || request.TargetSignature == nil {
		return nil, errors.New("ordinary named calls require the selected prepared signature")
	}
	_, candidates, err := plDebugLoadNativeTargets(ctx, conn, request)
	if err != nil {
		return nil, err
	}
	original := request.TargetSignature
	request.ordinary = true
	plan, err := plDebugSelectNativeTarget(candidates, request)
	if err != nil {
		return nil, err
	}
	current, err := plOrdinaryTargetSignature(ctx, conn, plan.target, oci)
	if err != nil {
		return nil, err
	}
	fresh, err := plDebugNativeJSONValue(current)
	if err != nil {
		return nil, err
	}
	if !reflect.DeepEqual(original, fresh) {
		return nil, errors.New("the selected ordinary signature or declared types changed; refresh metadata and confirm again")
	}
	plan.typesPrepared = true
	return plan, nil
}

func (p *plDebugNativePlan) ordinaryBlock() (plDebugNativeBlock, error) {
	var token [6]byte
	if _, err := rand.Read(token[:]); err != nil {
		return plDebugNativeBlock{}, err
	}
	prefix := "DBX_" + strings.ToUpper(hex.EncodeToString(token[:])) + "_"
	body := p.render(prefix)
	start := "DECLARE\n" + body.Declarations + "BEGIN\n" + body.Initialization
	if body.Initialization != "" {
		start += "  DECLARE\n" + body.ScopedDeclarations + "  BEGIN\n"
	}
	// Return the successful call phase before cursor/LOB transport can fail.
	// Unhandled target errors must reach Oracle to preserve statement atomicity.
	ending := body.After + body.Completion
	if body.Initialization != "" {
		ending += "  END;\n"
	}
	sqlText := start + body.Source + ending + fmt.Sprintf(":%d := 0;\n:%d := NULL;\nEND;", p.prefixCount()+1, p.prefixCount()+2)
	if len(sqlText) > 1024*1024 {
		return plDebugNativeBlock{}, fmt.Errorf("ordinary named call generated SQL byte budget exceeded")
	}
	return plDebugNativeBlock{SQL: sqlText, PrivateNames: body.PrivateNames,
		CallLine:     strings.Count(start, "\n") + body.CallLine,
		CallLastLine: strings.Count(start, "\n") + body.CallLastLine}, nil
}

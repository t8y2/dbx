package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type plDebugRetainedResult struct {
	manifest map[string]interface{}
	text     []uint16
	binary   []byte
	rows     []json.RawMessage
}

type plDebugResultCache struct {
	generation string
	used       int
	entries    []plDebugRetainedResult
}

func (plan *plDebugNativePlan) resultPayloadBudget() int {
	left := plDebugTypedResultBytes - 4096
	for _, argument := range plan.outputs() {
		if !argument.retainedOutput() {
			continue
		}
		path := "$return"
		if argument.Name != nil {
			path = *argument.Name
		}
		maximum := map[string]interface{}{"generation": strings.Repeat("x", 32), "resultId": strings.Repeat("x", 32), "encoding": "base64", "length": plDebugTypedResultBytes, "lengthUnit": "utf16", "complete": false, "truncated": false, "state": "available", "error": strings.Repeat("x", 64), "errorPath": path}
		encoded, _ := json.Marshal(maximum)
		left -= len(encoded)
	}
	if left < 0 {
		return 0
	}
	return left
}

func plDebugResultToken() (string, error) {
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(token[:]), nil
}

func plDebugCopyResultMap(source map[string]interface{}) map[string]interface{} {
	result := make(map[string]interface{}, len(source))
	for key, value := range source {
		result[key] = value
	}
	return result
}

func (cache *plDebugResultCache) retain(data []byte, binary bool, path string) (map[string]interface{}, error) {
	return cache.retainWithState(data, binary, path, true, "")
}

func (cache *plDebugResultCache) retainWithState(data []byte, binary bool, path string, sourceComplete bool, sourceError string) (map[string]interface{}, error) {
	const reserve = 4096
	remaining := plDebugTypedResultBytes - cache.used - reserve
	if remaining < 0 {
		return nil, errors.New("debugger result cache budget exhausted")
	}
	if cache.generation == "" {
		var err error
		cache.generation, err = plDebugResultToken()
		if err != nil {
			return nil, err
		}
	}
	id, err := plDebugResultToken()
	if err != nil {
		return nil, err
	}
	complete := sourceComplete
	encoding, unit := "utf16", "utf16"
	entry := plDebugRetainedResult{}
	bytes := len(data)
	length := 0
	if binary {
		encoding, unit = "base64", "bytes"
		capacity := remaining / 4 * 3
		if len(data) > capacity {
			data = data[:capacity]
			complete = false
		}
		entry.binary = append([]byte{}, data...)
		bytes = base64.StdEncoding.EncodedLen(len(data))
		length = len(data)
	} else {
		if !utf8.Valid(data) {
			return nil, errors.New("debugger result text is not UTF-8")
		}
		if len(data) > remaining {
			end := remaining
			for end > 0 && !utf8.RuneStart(data[end]) {
				end--
			}
			data = data[:end]
			complete = false
		}
		entry.text = utf16.Encode([]rune(string(data)))
		bytes = len(data)
		length = len(entry.text)
	}
	state := "available"
	if !complete {
		state = "partial"
	}
	entry.manifest = map[string]interface{}{"generation": cache.generation, "resultId": id, "encoding": encoding, "length": length, "lengthUnit": unit, "complete": complete, "truncated": !complete && sourceError == "", "state": state, "errorPath": path}
	if sourceError != "" {
		entry.manifest["error"] = sourceError
	}
	metadata, err := json.Marshal(entry.manifest)
	if err != nil {
		return nil, err
	}
	if len(metadata) > reserve || bytes+len(metadata) > plDebugTypedResultBytes-cache.used {
		return nil, errors.New("debugger result metadata exceeds cache budget")
	}
	cache.used += bytes + len(metadata)
	cache.entries = append(cache.entries, entry)
	return plDebugCopyResultMap(entry.manifest), nil
}

func (cache *plDebugResultCache) retainCursor(captured *plDebugCursorRows, path string, readError error, released bool) (map[string]interface{}, error) {
	const reserve = 4096
	available := plDebugTypedResultBytes - cache.used - reserve
	if available < 0 {
		return nil, errors.New("debugger result cache budget exhausted")
	}
	// Publish the cursor and its nested values together. A row which does not
	// fit must not leave readable orphan values in the existing result cache.
	staged := *cache
	staged.entries = staged.entries[:len(staged.entries):len(staged.entries)]
	if staged.generation == "" {
		var err error
		staged.generation, err = plDebugResultToken()
		if err != nil {
			return nil, err
		}
	}
	id, err := plDebugResultToken()
	if err != nil {
		return nil, err
	}
	rows := make([]json.RawMessage, 0, len(captured.rows))
rowLoop:
	for rowIndex, capturedCells := range captured.rows {
		used, count := staged.used, len(staged.entries)
		cells := append([]plDebugCursorCell(nil), capturedCells...)
		for column, cell := range cells {
			if cell.payload == nil {
				continue
			}
			ref, err := staged.retain(cell.payload, cell.binary, fmt.Sprintf("%s[%d][%d]", path, rowIndex, column))
			if err != nil || ref["complete"] != true {
				staged.used, staged.entries = used, staged.entries[:count]
				break rowLoop
			}
			cells[column].ResultRef = ref
		}
		row, err := json.Marshal(cells)
		if err != nil {
			return nil, err
		}
		if staged.used-cache.used+len(row)+1 > available || len(row)+2 > plDebugCursorPageBytes {
			staged.used, staged.entries = used, staged.entries[:count]
			break
		}
		staged.used += len(row) + 1
		rows = append(rows, row)
	}
	length := len(rows)
	truncated := captured.truncated || length < len(captured.rows)
	complete := captured.reachedEOF && !captured.hasCellError && !truncated && readError == nil && released
	state := "available"
	if !complete {
		state = "partial"
	}
	manifest := map[string]interface{}{
		"generation": staged.generation, "resultId": id, "kind": "rows", "columns": captured.columns,
		"length": length, "lengthUnit": "rows", "complete": complete, "truncated": truncated, "state": state, "errorPath": path,
	}
	if captured.hasCellError {
		manifest["error"] = "One or more cursor cells could not be represented accurately"
	}
	if readError != nil {
		manifest["error"] = "Cursor result transfer failed"
	}
	if !released {
		manifest["cursorReleaseState"] = "unknown"
		manifest["error"] = "Cursor release could not be confirmed"
	}
	metadata, err := json.Marshal(manifest)
	if err != nil {
		return nil, err
	}
	if len(metadata) > reserve || len(metadata) > plDebugTypedResultBytes-staged.used {
		return nil, errors.New("debugger cursor result metadata exceeds cache budget")
	}
	staged.used += len(metadata)
	staged.entries = append(staged.entries, plDebugRetainedResult{manifest: manifest, rows: rows})
	*cache = staged
	return plDebugCopyResultMap(manifest), nil
}

func (cache *plDebugResultCache) manifests() []map[string]interface{} {
	result := []map[string]interface{}{}
	for _, entry := range cache.entries {
		result = append(result, plDebugCopyResultMap(entry.manifest))
	}
	return result
}

func (cache *plDebugResultCache) page(generation, id string, offset, limit int) (map[string]interface{}, error) {
	if generation != cache.generation || generation == "" {
		return nil, errors.New("unknown debugger result identity")
	}
	for _, entry := range cache.entries {
		if entry.manifest["resultId"] != id {
			continue
		}
		length := entry.manifest["length"].(int)
		if entry.manifest["kind"] == "rows" {
			if offset < 0 || offset > length || limit < 1 || limit > plDebugCursorPageRows {
				return nil, errors.New("invalid debugger cursor page bounds")
			}
			end, bytes := offset, 1
			for end < length && end-offset < limit && bytes+len(entry.rows[end])+1 <= plDebugCursorPageBytes {
				bytes += len(entry.rows[end]) + 1
				end++
			}
			if end == offset && offset < length {
				return nil, errors.New("debugger cursor row exceeds its page budget")
			}
			result := plDebugCopyResultMap(entry.manifest)
			result["offset"], result["nextOffset"], result["eof"], result["rows"] = offset, end, end == length, append([]json.RawMessage{}, entry.rows[offset:end]...)
			return result, nil
		}
		if offset < 0 || offset > length || limit < 1 || limit > 64*1024 {
			return nil, errors.New("invalid debugger result page bounds")
		}
		end := length
		if limit < length-offset {
			end = offset + limit
		}
		var data string
		if entry.manifest["encoding"] == "utf16" {
			if offset > 0 && offset < length && entry.text[offset] >= 0xDC00 && entry.text[offset] <= 0xDFFF {
				return nil, errors.New("result offset splits a surrogate pair")
			}
			if end < length && end > offset && entry.text[end-1] >= 0xD800 && entry.text[end-1] <= 0xDBFF {
				end--
			}
			if end == offset && offset < length {
				return nil, errors.New("page limit cannot contain the next surrogate pair")
			}
			data = string(utf16.Decode(entry.text[offset:end]))
		} else {
			data = base64.StdEncoding.EncodeToString(entry.binary[offset:end])
		}
		result := plDebugCopyResultMap(entry.manifest)
		result["offset"], result["nextOffset"], result["eof"], result["data"] = offset, end, end == length, data
		return result, nil
	}
	return nil, errors.New("unknown debugger result identity")
}

func (entry *plDebugNativeEntry) results() map[string]interface{} {
	entry.mu.Lock()
	defer entry.mu.Unlock()
	state := "pending"
	if entry.captureFinished {
		state = "available"
		if value, ok := entry.namedResult["outParamsState"].(string); ok {
			state = value
		}
	}
	return map[string]interface{}{"results": entry.resultCache.manifests(), "collectionState": state}
}

func (entry *plDebugNativeEntry) resultPage(params map[string]json.RawMessage) (interface{}, error) {
	var offset, limit int
	for _, key := range []string{"offset", "limit"} {
		if bytes.Equal(bytes.TrimSpace(params[key]), []byte("null")) {
			return nil, errors.New("result page bounds must be integers")
		}
	}
	if err := json.Unmarshal(params["offset"], &offset); err != nil {
		return nil, errors.New("result page offset must be an integer")
	}
	if err := json.Unmarshal(params["limit"], &limit); err != nil {
		return nil, errors.New("result page limit must be an integer")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	return entry.resultCache.page(stringParam(params, "generation"), stringParam(params, "resultId"), offset, limit)
}

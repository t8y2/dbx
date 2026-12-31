package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"unsafe"

	"github.com/ebitengine/purego"
)

type sessionOptions struct {
	StateDir   string          `json:"stateDir"`
	Database   string          `json:"database"`
	Connection json.RawMessage `json:"connection"`
}

type coreReply struct {
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

type coreSession struct {
	library      nativeLibrary
	session      uintptr
	openSession  func(string, *uintptr, *uintptr) unsafe.Pointer
	querySession func(uintptr, string, *uintptr) unsafe.Pointer
	describeSQL  func(uintptr, string, *uintptr) unsafe.Pointer
	extractCells func(string, *uintptr) unsafe.Pointer
	closeSession func(uintptr)
	freeReply    func(unsafe.Pointer)
}

func openCore(path string, options sessionOptions) (*coreSession, error) {
	// Loading an explicit absolute path avoids platform library search paths.
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	request, err := json.Marshal(options)
	if err != nil {
		return nil, fmt.Errorf("encode DBX session options: %w", err)
	}
	library, err := loadLibrary(path)
	if err != nil {
		return nil, fmt.Errorf("load DBX Rust core: %w", err)
	}
	core := &coreSession{library: library}
	if err := core.bind(); err != nil {
		core.close()
		return nil, err
	}

	var size uintptr
	reply := core.openSession(string(request), &core.session, &size)
	if reply != nil {
		_, err := core.decodeReply(reply, size)
		core.close()
		if err == nil {
			err = errors.New("unexpected response opening DBX session")
		}
		return nil, err
	}
	if core.session == 0 {
		core.close()
		return nil, errors.New("DBX core failed to open a session")
	}
	return core, nil
}

func (core *coreSession) bind() error {
	var version func() uint32
	symbols := []struct {
		name   string
		target any
	}{
		{"dbx_viva_abi_version", &version},
		{"dbx_viva_open", &core.openSession},
		{"dbx_viva_query", &core.querySession},
		{"dbx_viva_describe", &core.describeSQL},
		{"dbx_viva_extract", &core.extractCells},
		{"dbx_viva_close", &core.closeSession},
		{"dbx_viva_free", &core.freeReply},
	}
	for _, symbol := range symbols {
		address, err := core.library.lookup(symbol.name)
		if err != nil {
			return fmt.Errorf("load DBX C ABI symbol %s: %w", symbol.name, err)
		}
		purego.RegisterFunc(symbol.target, address)
	}
	if actual := version(); actual != 2 {
		return fmt.Errorf("unsupported DBX C ABI version %d", actual)
	}
	return nil
}

// queryPageReply is the first page of a query and the statement that read it.
type queryPageReply struct {
	ExecutedSQL string          `json:"executedSql"`
	Query       json.RawMessage `json:"query"`
}

func (core *coreSession) query(sql string, pageSize int) (queryPageReply, error) {
	var page queryPageReply
	if strings.ContainsRune(sql, '\x00') {
		return page, errors.New("SQL contains a NUL character")
	}
	request, err := json.Marshal(struct {
		SQL      string `json:"sql"`
		PageSize int    `json:"pageSize"`
	}{sql, pageSize})
	if err != nil {
		return page, err
	}
	err = core.call(core.querySession, string(request), &page)
	return page, err
}

func (core *coreSession) describe(sql string) (resultSource, error) {
	var source resultSource
	err := core.call(core.describeSQL, sql, &source)
	return source, err
}

// extract is the clipboard text of a block of cells: the value itself for one, and
// otherwise TSV that tells an empty string from NULL.
func (core *coreSession) extract(columns []string, rows [][]value) (string, error) {
	type column struct {
		DisplayName string `json:"displayName"`
		SourceIndex int    `json:"sourceIndex"`
	}
	request := struct {
		Version   int       `json:"version"`
		Extractor string    `json:"extractor"`
		Columns   []column  `json:"columns"`
		Selected  []int     `json:"selectedColumnIndexes"`
		Rows      [][]value `json:"rows"`
		Options   struct {
			TSV struct {
				NullText string `json:"nullText"`
			} `json:"dsv"`
		} `json:"options"`
	}{Version: 1, Extractor: "tsv", Rows: rows}
	if len(rows) == 1 && len(columns) == 1 {
		request.Extractor = "raw"
	}
	for i, name := range columns {
		request.Columns = append(request.Columns, column{name, i})
		request.Selected = append(request.Selected, i)
	}
	input, err := json.Marshal(request)
	if err != nil {
		return "", err
	}
	var size uintptr
	data, err := core.decodeReply(core.extractCells(string(input), &size), size)
	if err != nil {
		return "", err
	}
	var output struct {
		Text string `json:"text"`
	}
	err = json.Unmarshal(data, &output)
	return output.Text, err
}

func (core *coreSession) call(function func(uintptr, string, *uintptr) unsafe.Pointer, input string, into any) error {
	var size uintptr
	data, err := core.decodeReply(function(core.session, input, &size), size)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, into)
}

func (core *coreSession) decodeReply(reply unsafe.Pointer, size uintptr) (json.RawMessage, error) {
	if reply == nil {
		return nil, errors.New("DBX core returned no response")
	}
	defer core.freeReply(reply)
	if size == 0 || size > math.MaxInt {
		return nil, errors.New("DBX core returned an invalid response size")
	}

	var response coreReply
	// RawMessage copies the result bytes before the Rust allocation is released.
	if err := json.Unmarshal(unsafe.Slice((*byte)(reply), int(size)), &response); err != nil {
		return nil, fmt.Errorf("decode DBX core response: %w", err)
	}
	if response.Error != "" {
		return nil, errors.New(response.Error)
	}
	if len(response.Result) == 0 {
		return nil, errors.New("DBX core returned no result")
	}
	return response.Result, nil
}

func (core *coreSession) close() {
	if core.session != 0 {
		core.closeSession(core.session)
		core.session = 0
	}
	core.library.close()
}

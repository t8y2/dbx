package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"unsafe"

	"github.com/ebitengine/purego"
)

type sessionOptions struct {
	StateDir    string            `json:"stateDir"`
	OwnDir      string            `json:"ownDir"` // of this client, whatever StateDir is
	Connections []json.RawMessage `json:"connections"`
	Windowless  bool              `json:"windowless,omitempty"` // serves no MCP client
}

// target is the connection and database a call is for.
type target struct {
	ConnectionID string `json:"connectionId"`
	Database     string `json:"database"`
	Schema       string `json:"schema,omitempty"`
}

type coreReply struct {
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

type coreSession struct {
	library      nativeLibrary
	session      uintptr
	openSession  func(string, *uintptr, *uintptr) unsafe.Pointer
	callMethod   func(uintptr, string, string, *uintptr) unsafe.Pointer
	closeSession func(uintptr)
	freeReply    func(unsafe.Pointer)
}

// openCore loads the library at path, or the one that came with the program.
func openCore(path string, options sessionOptions) (*coreSession, error) {
	if path == "" {
		found, err := findLibrary()
		if err != nil {
			return nil, err
		}
		path = found
	}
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
		{"dbx_viva_call", &core.callMethod},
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
	if actual := version(); actual != 3 {
		return fmt.Errorf("unsupported DBX C ABI version %d", actual)
	}
	return nil
}

// call runs a method of dbx-core and waits for it, so it is for a background
// goroutine unless the method does no I/O. The methods are in
// crates/dbx-viva-ffi/src/methods.rs; each area of the application wraps its own.
func (core *coreSession) call(method string, params, result any) error {
	input, err := json.Marshal(params)
	if err != nil {
		return err
	}
	var size uintptr
	data, err := core.decodeReply(core.callMethod(core.session, method, string(input), &size), size)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, result)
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

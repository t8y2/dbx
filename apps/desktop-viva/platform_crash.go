package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/vivaui/viva/app"
)

// crashLog is the file that tells what stopped the window, empty until something does.
var crashLog atomic.Pointer[string]

// crashFile is where the last crash is described.
func crashFile(stateDir string) string { return filepath.Join(stateDir, "viva-crash.log") }

// recordCrashes keeps the stack of a panic in the state directory. Viva closes the window
// after one and returns only its message. The stack has places in the program and no data.
func recordCrashes(stateDir string) {
	path := crashFile(stateDir)
	app.SetFaultHandler(func(fault app.Fault) {
		text := fmt.Sprintf("%s\n%s\n%s: %s\n\n%s\n", time.Now().Format(time.RFC3339), version(), fault.Where, fault.Message, fault.Stack)
		if os.WriteFile(path, []byte(text), 0o600) == nil {
			crashLog.Store(&path)
		}
	})
}

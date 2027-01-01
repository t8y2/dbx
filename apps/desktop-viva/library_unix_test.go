//go:build linux || darwin

package main

import (
	"os"
	"runtime"
	"testing"

	"github.com/ebitengine/purego"
)

// A driver or a plugin may end while the core still writes to it. The core does
// so on its own threads, where Go does not turn the signal into an error.
func TestTheCoreMayWriteToAProcessThatHasEnded(t *testing.T) {
	path := "libc.so.6"
	if runtime.GOOS == "darwin" {
		path = "/usr/lib/libSystem.B.dylib"
	}
	library, err := loadLibrary(path)
	if err != nil {
		t.Skip("no C library to borrow a thread from:", err)
	}
	var (
		fdopen        func(fd int32, mode string) uintptr
		fputs         func(text string, file uintptr) int32
		pthreadCreate func(thread *uintptr, attributes, start, argument uintptr) int32
		pthreadJoin   func(thread uintptr, result *uintptr) int32
	)
	for name, function := range map[string]any{
		"fdopen": &fdopen, "fputs": &fputs, "pthread_create": &pthreadCreate, "pthread_join": &pthreadJoin,
	} {
		purego.RegisterLibFunc(function, uintptr(library), name)
	}
	flush, err := library.lookup("fflush")
	if err != nil {
		t.Fatal(err)
	}

	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	file := fdopen(int32(writer.Fd()), "w")
	if file == 0 || fputs("text", file) < 0 {
		t.Fatal("cannot fill the buffer")
	}
	reader.Close()

	// The thread runs fflush(file), which writes the text to the closed pipe.
	var thread, result uintptr
	if code := pthreadCreate(&thread, 0, flush, file); code != 0 {
		t.Fatal("cannot start a thread:", code)
	}
	if code := pthreadJoin(thread, &result); code != 0 {
		t.Fatal("cannot wait for the thread:", code)
	}
	if int32(result) != -1 {
		t.Fatalf("the write returned %d, want an error", int32(result))
	}
}

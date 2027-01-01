//go:build linux || darwin

package main

import (
	"os/signal"
	"syscall"

	"github.com/ebitengine/purego"
)

type nativeLibrary uintptr

func loadLibrary(path string) (nativeLibrary, error) {
	// A Rust program ignores SIGPIPE when it starts; a library does not. Without
	// this, the core writing to a driver that has ended would end the client.
	signal.Ignore(syscall.SIGPIPE)
	handle, err := purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_LOCAL)
	return nativeLibrary(handle), err
}

func (library nativeLibrary) lookup(name string) (uintptr, error) {
	return purego.Dlsym(uintptr(library), name)
}

func (library nativeLibrary) close() {
	_ = purego.Dlclose(uintptr(library))
}

//go:build linux || darwin

package main

import "github.com/ebitengine/purego"

type nativeLibrary uintptr

func loadLibrary(path string) (nativeLibrary, error) {
	handle, err := purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_LOCAL)
	return nativeLibrary(handle), err
}

func (library nativeLibrary) lookup(name string) (uintptr, error) {
	return purego.Dlsym(uintptr(library), name)
}

func (library nativeLibrary) close() {
	_ = purego.Dlclose(uintptr(library))
}

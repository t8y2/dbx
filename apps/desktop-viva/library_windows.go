package main

import "golang.org/x/sys/windows"

type nativeLibrary windows.Handle

func loadLibrary(path string) (nativeLibrary, error) {
	handle, err := windows.LoadLibrary(path)
	return nativeLibrary(handle), err
}

func (library nativeLibrary) lookup(name string) (uintptr, error) {
	return windows.GetProcAddress(windows.Handle(library), name)
}

func (library nativeLibrary) close() {
	_ = windows.FreeLibrary(windows.Handle(library))
}

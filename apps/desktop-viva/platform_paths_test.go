package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLibraryBesideTheProgram(t *testing.T) {
	name := coreFile[runtime.GOOS]
	if name == "" {
		name = "libdbx_viva_ffi.so"
	}
	for _, place := range []string{"bin", "Frameworks", "lib/dbx-viva"} {
		root := t.TempDir()
		program := filepath.Join(root, "bin")
		if _, err := libraryBeside(program); err == nil {
			t.Fatal("found a library where there is none")
		}
		path := filepath.Join(root, filepath.FromSlash(place), name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if found, err := libraryBeside(program); found != path || err != nil {
			t.Errorf("%s: found %q, %v", place, found, err)
		}
	}
}

func TestDataDirectory(t *testing.T) {
	t.Setenv("DBX_DATA_DIR", "elsewhere")
	if path, err := dataDirectory(); path != "elsewhere" || err != nil {
		t.Errorf("DBX_DATA_DIR: %q, %v", path, err)
	}
	t.Setenv("DBX_DATA_DIR", "")
	home := t.TempDir()
	t.Setenv("HOME", home)
	want := map[string]string{
		"darwin":  filepath.Join(home, "Library", "Application Support"),
		"windows": filepath.Join(home, "Roaming"),
		"linux":   filepath.Join(home, ".local", "share"),
	}[runtime.GOOS]
	t.Setenv("AppData", filepath.Join(home, "Roaming"))
	t.Setenv("XDG_DATA_HOME", "relative") // which the specification says to ignore
	if path, err := dataDirectory(); path != filepath.Join(want, "com.dbx.viva") || err != nil {
		t.Errorf("%q, %v", path, err)
	}
}

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// coreFile is the file cargo builds of crates/dbx-viva-ffi.
var coreFile = map[string]string{"windows": "dbx_viva_ffi.dll", "darwin": "libdbx_viva_ffi.dylib"}

// findLibrary is the Rust library that belongs to the program: beside it, where a build and
// a portable copy have it, in the Frameworks of a macOS bundle, or in lib/dbx-viva next to
// the bin of a Linux package and its unpacked archive. No other place is searched, so none can put its own there.
func findLibrary() (string, error) {
	program, err := os.Executable()
	if err != nil {
		return "", err
	}
	if program, err = filepath.EvalSymlinks(program); err != nil {
		return "", err
	}
	return libraryBeside(filepath.Dir(program))
}

func libraryBeside(directory string) (string, error) {
	name := coreFile[runtime.GOOS]
	if name == "" {
		name = "libdbx_viva_ffi.so"
	}
	for _, place := range []string{".", "../Frameworks", "../lib/dbx-viva", "lib/dbx-viva"} {
		path := filepath.Join(directory, place, name)
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			return path, nil
		}
	}
	return "", fmt.Errorf("%s is missing beside the program in %s; name it with -library", name, directory)
}

// dataDirectory is where the client keeps its data when nobody names another place. It is not
// the com.dbx.app of the desktop client, whose data a preview must not change unasked, but in
// the same place of the system, which Rust calls dirs::data_dir. DBX_DATA_DIR moves the data
// of every DBX client.
func dataDirectory() (string, error) {
	if path := os.Getenv("DBX_DATA_DIR"); path != "" {
		return path, nil
	}
	return ownDirectory()
}

// ownDirectory is the place of this client alone, also when it works on the data of another.
func ownDirectory() (string, error) {
	base, err := os.UserConfigDir() // Application Support and AppData\Roaming
	if runtime.GOOS == "linux" {
		if base, err = os.Getenv("XDG_DATA_HOME"), nil; !filepath.IsAbs(base) {
			base, err = os.UserHomeDir()
			base = filepath.Join(base, ".local", "share")
		}
	}
	if err != nil {
		return "", fmt.Errorf("find the directory for user data: %w; name one with -state-dir", err)
	}
	if strings.TrimSpace(base) == "" {
		return "", errors.New("the directory for user data is unknown; name one with -state-dir")
	}
	return filepath.Join(base, "com.dbx.viva"), nil
}

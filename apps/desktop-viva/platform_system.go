//go:build !windows

package main

import (
	"bufio"
	"cmp"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// systemName is the operating system and its version, for a report. It can take a moment.
func systemName() string {
	if runtime.GOOS == "darwin" {
		out, err := exec.Command("sw_vers", "-productVersion").Output()
		if err != nil {
			return "macOS"
		}
		return strings.TrimSpace("macOS " + string(out))
	}
	for _, path := range []string{"/etc/os-release", "/usr/lib/os-release"} {
		if file, err := os.Open(path); err == nil {
			defer file.Close()
			return releaseName(bufio.NewScanner(file))
		}
	}
	return runtime.GOOS
}

// releaseName reads the name of a Linux from os-release(5).
func releaseName(lines *bufio.Scanner) string {
	fields := map[string]string{}
	for lines.Scan() {
		if name, value, ok := strings.Cut(lines.Text(), "="); ok {
			fields[name] = strings.Trim(value, `"'`)
		}
	}
	return cmp.Or(fields["PRETTY_NAME"], strings.TrimSpace(fields["NAME"]+" "+fields["VERSION_ID"]), "Linux")
}

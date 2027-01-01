package main

import (
	"fmt"

	"golang.org/x/sys/windows"
)

// systemName is the operating system and its version, for a report. Windows 11 still says
// that it is 10.0; only its build tells.
func systemName() string {
	v := windows.RtlGetVersion()
	name := "Windows"
	if v.MajorVersion == 10 {
		if name = "Windows 10"; v.BuildNumber >= 22000 {
			name = "Windows 11"
		}
	}
	return fmt.Sprintf("%s (%d.%d.%d)", name, v.MajorVersion, v.MinorVersion, v.BuildNumber)
}

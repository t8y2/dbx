package main

import (
	_ "embed"
	"regexp"
	"runtime"
	"runtime/debug"
)

//go:embed viva.toml
var packageFile string

// version is what the packages say, and the commit the program was built from.
func version() string {
	number := regexp.MustCompile(`(?m)^version = "(.+)"`).FindStringSubmatch(packageFile)[1]
	commit := ""
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, setting := range info.Settings {
			if setting.Key == "vcs.revision" {
				commit = setting.Value[:min(9, len(setting.Value))] + ", "
			}
		}
	}
	return "DBX Viva " + number + " (" + commit + runtime.GOOS + "/" + runtime.GOARCH + ")"
}

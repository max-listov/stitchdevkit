//go:build devkit_test_crash

package main

import (
	"os"
	"time"
)

// crashAfter is set at build time (-X main.crashAfter=1500ms) in a binary the tests build to prove
// what an update does with a switch that dies: at once when it is zero, before it could say it is
// ready, or that long after it started. `check` and `handover` are left alone, as the installer
// and systemd run them. No release builds this file.
var crashAfter = "0s"

func init() {
	if len(os.Args) > 1 && (os.Args[1] == "check" || os.Args[1] == "handover") {
		return
	}
	after, err := time.ParseDuration(crashAfter)
	if err != nil || after <= 0 {
		os.Exit(3)
	}
	time.AfterFunc(after, func() { os.Exit(3) })
}

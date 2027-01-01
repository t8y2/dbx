//go:build !windows

package main

import "syscall"

// detachedProcess puts a process in a session of its own, which the end of this one and of
// its terminal does not reach.
func detachedProcess() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setsid: true} }

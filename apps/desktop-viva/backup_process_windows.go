package main

import "syscall"

// detachedProcess leaves the console and the process group of this one.
func detachedProcess() *syscall.SysProcAttr {
	const detached, newGroup = 0x00000008, 0x00000200
	return &syscall.SysProcAttr{CreationFlags: detached | newGroup, HideWindow: true}
}

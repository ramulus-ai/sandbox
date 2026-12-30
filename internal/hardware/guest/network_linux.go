// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux && (amd64 || arm64)

package guest

import (
	"runtime"
	"syscall"
	"unsafe"
)

// Stack a deny filter on the existing OCI seccomp policy. Even a private
// network namespace can have VM sockets. The child inherits no socket FDs
// and cannot create sockets of any family or submit asynchronous socket I/O.
func denySockets() bool {
	const (
		loadWord           = 0x20
		jumpEqual          = 0x15
		jumpAtLeast        = 0x35
		ret                = 0x06
		killProcess        = 0x80000000
		deny               = 0x00050000 | uint32(syscall.EPERM)
		allow              = 0x7fff0000
		setModeFilter      = 1
		synchronizeThreads = 1
	)
	// Linux UAPI audit architectures, syscall numbers for the two supported ABIs.
	arch, nr := uint32(0xc000003e), uintptr(317)
	if runtime.GOARCH == "arm64" {
		arch, nr = 0xc00000b7, 277
	}
	filter := []syscall.SockFilter{
		{Code: loadWord, K: 4}, // seccomp_data.arch
		{Code: jumpEqual, Jt: 1, K: arch},
		{Code: ret, K: killProcess},
		{Code: loadWord, K: 0},                    // seccomp_data.nr
		{Code: jumpAtLeast, Jf: 1, K: 0x40000000}, // no x32 syscall table
		{Code: ret, K: killProcess},
	}
	const ioUringSetup = 425
	for _, call := range []uint32{syscall.SYS_SOCKET, syscall.SYS_SOCKETPAIR, syscall.SYS_CONNECT,
		ioUringSetup, ioUringSetup + 1, ioUringSetup + 2} {
		filter = append(filter, syscall.SockFilter{Code: jumpEqual, Jf: 1, K: call}, syscall.SockFilter{Code: ret, K: deny})
	}
	filter = append(filter, syscall.SockFilter{Code: ret, K: allow})
	program := syscall.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	result, _, errno := syscall.Syscall(nr, setModeFilter, synchronizeThreads, uintptr(unsafe.Pointer(&program)))
	runtime.KeepAlive(filter)
	if result != 0 || errno != 0 {
		return false
	}
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.Close(fd)
	}
	return err == syscall.EPERM
}

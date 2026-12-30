// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux && (amd64 || arm64)

package guest

import (
	"net"
	"os"
	"strconv"
	"strings"
	"syscall"
)

func quota(path string) string {
	data, err := os.ReadFile("/sys/fs/cgroup/" + path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func scratch(path string, maxBytes uint64) bool {
	var fs syscall.Statfs_t
	const tmpfs = 0x01021994
	const noSuidDevExec = 2 | 4 | 8
	return syscall.Statfs(path, &fs) == nil && fs.Type == tmpfs && fs.Flags&noSuidDevExec == noSuidDevExec &&
		fs.Bsize > 0 && fs.Blocks > 0 && fs.Blocks <= maxBytes/uint64(fs.Bsize)
}

// Verify effective guest controls too. A VM which silently ignores OCI
// resource limits, seccomp or mount flags must never run the command.
func isolated(p Launch) bool {
	if os.Getuid() != 65534 || os.Getgid() != 65534 {
		return false
	}
	links, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, link := range links {
		if link.Flags&net.FlagLoopback == 0 {
			return false
		}
	}
	data, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return false
	}
	status := string(data)
	for _, line := range []string{"NoNewPrivs:\t1", "Seccomp:\t2", "CapEff:\t0000000000000000", "CapBnd:\t0000000000000000"} {
		if !strings.Contains(status, "\n"+line+"\n") {
			return false
		}
	}
	var root syscall.Statfs_t
	return syscall.Statfs("/", &root) == nil && root.Flags&1 == 1 &&
		scratch("/workspace", 64<<20) && scratch("/tmp", 16<<20) &&
		quota("cpu.max") == strconv.Itoa(p.CPUs*100000)+" 100000" &&
		quota("pids.max") == "128" && quota("memory.swap.max") == "0" &&
		quota("memory.max") == strconv.FormatInt(int64(p.MemoryMB)<<20, 10) && denySockets()
}

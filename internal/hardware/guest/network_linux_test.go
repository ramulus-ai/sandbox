// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux && (amd64 || arm64)

package guest

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

// A disposable, unprivileged subprocess contains the irreversible filter.
// This does not require or exercise a VM, Docker or access to any socket.
func TestNetworkFilter(t *testing.T) {
	if os.Args[len(os.Args)-1] == "filter-child" {
		const noNewPrivileges = 38
		if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, noNewPrivileges, 1, 0, 0, 0, 0); errno != 0 || !denySockets() {
			os.Exit(1)
		}
		for _, domain := range []int{syscall.AF_INET, syscall.AF_INET6, syscall.AF_UNIX, 40 /* AF_VSOCK */} {
			if fd, err := syscall.Socket(domain, syscall.SOCK_DGRAM, 0); err != syscall.EPERM || fd != -1 {
				os.Exit(2)
			}
		}
		os.Exit(0)
	}
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), path, "-test.run=^TestNetworkFilter$", "--", "filter-child")
	cmd.Env = []string{"HOME=/tmp"}
	if err := cmd.Run(); err != nil {
		t.Fatal("deny filter verification failed", err)
	}
}

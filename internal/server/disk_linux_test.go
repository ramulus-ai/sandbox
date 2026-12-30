// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"os"
	"strings"
	"syscall"
	"testing"
)

// This fixture requires an actual client-rw, server-read-only NFSv4 mount.
// It never writes to the mount or changes any host configuration.
func TestServerDeniedNFSMount(t *testing.T) {
	path := os.Getenv("SANDBOX_TEST_DENIED_NFS")
	if path == "" {
		t.Skip("set SANDBOX_TEST_DENIED_NFS to a private rw mount denied writes by its NFSv4 server")
	}
	if _, err := privateDir(path); err != nil {
		t.Fatal("fixture must be a private directory owned by the service user")
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil || st.Type != 0x6969 || st.Flags&1 != 0 {
		t.Fatal("fixture must be mounted rw on the NFS client")
	}
	table, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil || !strings.Contains(mountSource(string(table), path, "nfs4"), ":/") {
		t.Fatal("fixture must be an NFSv4 mount root")
	}
	if err := syscall.Access(path, 2); !errors.Is(err, syscall.EACCES) && !errors.Is(err, syscall.EROFS) {
		t.Fatalf("expected the server to deny write access, got %v", err)
	}
	if _, err := inspectDisk(path); !errors.Is(err, errDisk) {
		t.Fatalf("expected preflight to reject a server-denied export, got %v", err)
	}
}

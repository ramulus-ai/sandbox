// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"math"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// Only operator-provisioned filesystems are supported. The daemon never
// mounts, formats or changes quotas and needs no additional capabilities.
func inspectDisk(path string) (disk, error) {
	resolved, err := privateDir(path)
	if err != nil {
		return disk{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return disk{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !os.SameFile(info, resolved) {
		return disk{}, errDisk
	}
	// An NFS client can mount rw even when its server grants only read
	// access. Ask the filesystem for directory access on this descriptor
	// without creating a probe file during preflight.
	const readWriteSearch = 4 | 2 | 1 // R_OK | W_OK | X_OK
	if syscall.Faccessat(int(f.Fd()), ".", readWriteSearch, 0) != nil {
		return disk{}, errDisk
	}
	var st syscall.Statfs_t
	if err := syscall.Fstatfs(int(f.Fd()), &st); err != nil {
		return disk{}, err
	}
	if st.Bsize <= 0 || st.Blocks == 0 || st.Files == 0 || st.Bavail > st.Blocks ||
		st.Ffree > st.Files || st.Blocks > math.MaxInt64/uint64(st.Bsize) || st.Flags&1 != 0 {
		return disk{}, errDisk
	}
	d := disk{
		blockSize: uint64(st.Bsize), dev: uint64(info.Sys().(*syscall.Stat_t).Dev), bytes: st.Blocks * uint64(st.Bsize),
		available: st.Bavail * uint64(st.Bsize), inodes: st.Files, free: st.Ffree,
	}
	switch st.Type {
	case 0xef53: // EXT4_SUPER_MAGIC
		d.kind = "ext4"
	case 0x6969: // NFS_SUPER_MAGIC
		d.kind = "nfs4"
	}
	if d.kind != "" {
		mounts, err := os.ReadFile("/proc/self/mountinfo")
		if err != nil {
			return disk{}, err
		}
		d.source = mountSource(string(mounts), path, d.kind)
	}
	return d, nil
}

func availableMemoryMB() (uint64, error) {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, err
	}
	for line := range strings.SplitSeq(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "MemAvailable:" && fields[2] == "kB" {
			n, err := strconv.ParseUint(fields[1], 10, 64)
			return n / 1024, err
		}
	}
	return 0, errors.New("cannot determine available memory")
}

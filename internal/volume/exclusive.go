// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"os"
	"path"
	"runtime"
	"syscall"
	"unsafe"
)

const supportsRevisions = (runtime.GOOS == "linux" || runtime.GOOS == "darwin") &&
	(runtime.GOARCH == "arm64" || runtime.GOARCH == "amd64")

// Probe the mounted filesystem before announcing conditional writes. Some
// filesystems reject otherwise supported rename flags. No real volume is used.
func (s Store) SupportsRevisions() bool {
	if !supportsRevisions || s.Root == "" {
		return false
	}
	dir, err := os.MkdirTemp(s.Root, ".revision-probe-")
	if err != nil {
		return false
	}
	defer os.RemoveAll(dir)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false
	}
	defer root.Close()
	return root.WriteFile("a", nil, 0600) == nil && root.WriteFile("b", nil, 0600) == nil &&
		renameExclusive(root, "a", "b") == ErrPrecondition && renameExclusive(root, "a", "c") == nil
}

// Publish a fully synced file or first missing subtree in one operation.
// os.Root.Rename permits replacement. A link/unlink pair can strand an
// unsupported hard link after a crash. Keep both parents rooted and pass
// only leaf names to the platform's exclusive rename. Fail closed if the
// kernel or filesystem does not support it.
func renameExclusive(root *os.Root, from, to string) error {
	var trap, flag uintptr
	switch {
	case !supportsRevisions:
		return syscall.ENOSYS
	case runtime.GOOS == "darwin":
		trap, flag = 488, 4 // renameatx_np, RENAME_EXCL
	case runtime.GOARCH == "arm64":
		trap, flag = 276, 1 // renameat2, RENAME_NOREPLACE
	default:
		trap, flag = 316, 1 // Linux amd64
	}
	const mode = os.O_RDONLY | syscall.O_DIRECTORY | syscall.O_NOFOLLOW
	src, err := root.OpenFile(path.Dir(from), mode, 0)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := root.OpenFile(path.Dir(to), mode, 0)
	if err != nil {
		return err
	}
	defer dst.Close()
	oldName, err := syscall.BytePtrFromString(path.Base(from))
	if err != nil {
		return err
	}
	newName, err := syscall.BytePtrFromString(path.Base(to))
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(trap, src.Fd(), uintptr(unsafe.Pointer(oldName)), dst.Fd(), uintptr(unsafe.Pointer(newName)), flag, 0)
	if errno == syscall.EEXIST || errno == syscall.ENOTEMPTY {
		return ErrPrecondition
	}
	if errno != 0 {
		return errno
	}
	return nil
}

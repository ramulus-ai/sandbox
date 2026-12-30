// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"
)

const (
	// MaxEntries bounds each archive and counts all directories, including empty ones.
	MaxEntries = 100_000
	maxNames   = 16 << 20 // Total bytes of relative paths.
	maxPath    = 4095
	maxDepth   = 64
)

var (
	ErrLimit  = errors.New("volume limit exceeded")
	ErrUnsafe = errors.New("unsafe volume path or file type")
)

func validPath(name string) bool {
	if len(name) > maxPath || name == "." || !fs.ValidPath(name) ||
		strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 ||
		strings.Count(name, "/") >= maxDepth {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if len(part) > 255 {
			return false
		}
	}
	return true
}

// The configured directories and their ancestors are controlled by the
// operator. Only the contents of a volume's data directory are task-writable.
func storageRoot(dir string, create bool) (*os.Root, error) {
	if dir == "" {
		return nil, ErrUnsafe
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if create && errors.Is(err, fs.ErrNotExist) {
		parent, err := storageRoot(filepath.Dir(dir), true)
		if err != nil {
			return nil, err
		}
		defer parent.Close()
		name := filepath.Base(dir)
		if err := mkdir(parent, name); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
		if err := syncDir(parent, "."); err != nil {
			return nil, err
		}
		return subRoot(parent, name)
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || dir == "/" {
		return nil, ErrUnsafe
	}
	r, err := os.OpenRoot(dir)
	return checkedRoot(r, info, err)
}

func subRoot(parent *os.Root, name string) (*os.Root, error) {
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, ErrUnsafe
	}
	r, err := parent.OpenRoot(name)
	return checkedRoot(r, info, err)
}

func checkedRoot(r *os.Root, before fs.FileInfo, err error) (*os.Root, error) {
	if err != nil {
		return nil, err
	}
	if after, err := r.Stat("."); err != nil || !os.SameFile(before, after) {
		r.Close()
		return nil, ErrUnsafe
	}
	return r, nil
}

func mkdir(root *os.Root, name string) error {
	if err := root.Mkdir(name, 0700); err != nil {
		return err
	}
	// Do not change the process-wide umask, even temporarily.
	if err := root.Chmod(name, 0700); err != nil {
		root.Remove(name)
		return err
	}
	return nil
}

func syncDir(root *os.Root, dir string) error {
	f, err := root.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func absent(root *os.Root, name string) error {
	_, err := root.Lstat(name)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil
	case err != nil:
		return err
	default:
		return fs.ErrExist
	}
}

func regular(info fs.FileInfo) bool {
	return info.Mode().IsRegular() && info.Sys().(*syscall.Stat_t).Nlink == 1
}

func sameDevice(a, b fs.FileInfo) bool {
	return a.Sys().(*syscall.Stat_t).Dev == b.Sys().(*syscall.Stat_t).Dev
}

// The caller checks each parent and supplies the final Lstat. Check the opened
// inode too. O_NONBLOCK prevents a swapped-in FIFO from hanging the service.
func openFile(root *os.Root, name string, before fs.FileInfo) (*os.File, error) {
	if !regular(before) {
		return nil, ErrUnsafe
	}
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	if err != nil || !regular(after) || !os.SameFile(before, after) || after.Size() != before.Size() {
		f.Close()
		return nil, ErrUnsafe
	}
	return f, nil
}

// writeFile only creates new files in private staging areas. The caller owns
// cleanup of the staging area on any failure, including a failed sync or close.
func writeFile(root *os.Root, name string, mode fs.FileMode, write func(*os.File) error) (err error) {
	f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	if err := write(f); err != nil {
		return err
	}
	if err := f.Chmod(mode); err != nil {
		return err
	}
	return f.Sync()
}

type usage struct {
	bytes        int64
	count, names int
}

func (u *usage) add(name string, size, limit int64) error {
	if u.count >= MaxEntries || len(name) > maxNames-u.names || size < 0 || u.bytes > limit || size > limit-u.bytes {
		return ErrLimit
	}
	u.count++
	u.names += len(name)
	u.bytes += size
	return nil
}

// Do not spin forever if a reader repeatedly makes no progress. Check for
// cancellation between short reads, including within a single encrypted block.
type input struct {
	ctx context.Context
	r   io.Reader
}

func (in input) Read(p []byte) (int, error) {
	for range 100 {
		if err := in.ctx.Err(); err != nil {
			return 0, err
		}
		if n, err := in.r.Read(p); n != 0 || err != nil || len(p) == 0 {
			return n, err
		}
	}
	return 0, io.ErrNoProgress
}

// Walk in batches so an untrusted directory cannot force an unbounded
// allocation before the file and path limits have been checked.
func eachName(root *os.Root, dir string, visit func(string) error) error {
	f, err := root.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		names, err := f.Readdirnames(128)
		for _, name := range names {
			if err := visit(name); err != nil {
				return err
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// Delete even read-only directories restored from a backup. Never chmod a
// file (which might be hard-linked) or descend through a symlink.
func removeTree(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return root.Remove(name)
	}
	parent, err := root.Stat(".")
	if err != nil {
		return err
	}
	if !sameDevice(info, parent) {
		return ErrUnsafe
	}
	if info.Mode().Perm()&0700 != 0700 {
		if err := root.Chmod(name, 0700); err != nil {
			return err
		}
	}
	child, err := subRoot(root, name)
	if err != nil {
		return err
	}
	defer child.Close()

	if err := eachName(child, ".", func(leaf string) error {
		return removeTree(child, leaf)
	}); err != nil {
		return err
	}
	return root.Remove(name)
}

func scan(ctx context.Context, root *os.Root, limit int64, visit func(string, fs.FileInfo) error) (usage, error) {
	var used usage
	base, err := root.Stat(".")
	if err != nil {
		return usage{}, err
	}
	var walk func(string) error
	walk = func(dir string) error {
		return eachName(root, dir, func(leaf string) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := path.Join(dir, leaf)
			if !validPath(name) {
				return ErrUnsafe
			}
			info, err := root.Lstat(name)
			if err != nil {
				return err
			}
			if !sameDevice(info, base) {
				return ErrUnsafe
			}
			size := info.Size()
			if info.IsDir() {
				size = 0
			} else if !regular(info) {
				return ErrUnsafe
			}
			if err := used.add(name, size, limit); err != nil {
				return err
			}
			if visit != nil {
				if err := visit(name, info); err != nil {
					return err
				}
			}
			if info.IsDir() {
				return walk(name)
			}
			return nil
		})
	}
	if err := walk("."); err != nil {
		return usage{}, err
	}
	return used, nil
}

// lookup returns the first missing component or the existing regular file.
// Check every component because os.Root permits links within its own tree.
func lookup(root *os.Root, name string) (string, fs.FileInfo, error) {
	if !validPath(name) {
		return "", nil, ErrUnsafe
	}
	base, err := root.Stat(".")
	if err != nil {
		return "", nil, err
	}
	var part string
	for elem := range strings.SplitSeq(name, "/") {
		part = path.Join(part, elem)
		info, err := root.Lstat(part)
		if errors.Is(err, fs.ErrNotExist) {
			return part, nil, nil
		}
		if err != nil {
			return "", nil, err
		}
		if !sameDevice(info, base) {
			return "", nil, ErrUnsafe
		}
		if part == name && regular(info) {
			return part, info, nil
		}
		if !info.IsDir() {
			return "", nil, ErrUnsafe
		}
	}
	return "", nil, ErrUnsafe
}

// A quota applies to the resulting tree, so an overwrite credits the old file.
// Count every newly introduced directory as well as the leaf.
func allowance(root *os.Root, name, first string, old fs.FileInfo, limit int64) (int64, error) {
	used, err := scan(context.Background(), root, math.MaxInt64, nil)
	if err != nil {
		return 0, err
	}
	if old != nil {
		used.bytes -= old.Size()
	} else {
		for p := name; ; p = path.Dir(p) {
			if err := used.add(p, 0, limit); err != nil {
				return 0, err
			}
			if p == first {
				break
			}
		}
	}
	if used.bytes < 0 || used.bytes > limit {
		return 0, ErrLimit
	}
	return limit - used.bytes, nil
}

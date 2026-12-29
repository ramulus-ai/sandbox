// SPDX-License-Identifier: AGPL-3.0-only

// Package volume stores standalone, single-host sandbox workspaces.
//
// The caller serializes mutations, stops task writers before taking a backup
// and unmounts task filesystems before deletion. Only Path(id) is exposed to
// tasks. Its parent and the two storage roots must remain service-controlled.
package volume

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

type Store struct {
	Root       string
	BackupRoot string // Separate, non-overlapping directory. Only needed for snapshots.
	Key        []byte // 32 secret bytes. Only needed for encrypted operations.
	MaxBytes   int64  // Logical bytes per volume. Zero selects 1 GiB.
}

type Entry struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

var (
	volumeID   = regexp.MustCompile("^(vol|env)_[0-9a-fA-F]{32}$")
	snapshotID = regexp.MustCompile("^snap_[0-9a-fA-F]{32}$")
)

const (
	dataDir = "data"
	staged  = "next"
)

func (s Store) limit() int64 {
	if s.MaxBytes == 0 {
		return 1 << 30
	}
	return s.MaxBytes
}

// Path returns the task mount path, or an empty string for invalid input.
// The caller must check that the volume has been successfully created.
func (s Store) Path(id string) string {
	if s.Root == "" || !volumeID.MatchString(id) {
		return ""
	}
	return filepath.Join(s.Root, id, dataDir)
}

func (s Store) volume(id string) (*os.Root, error) {
	if !volumeID.MatchString(id) {
		return nil, ErrUnsafe
	}
	base, err := storageRoot(s.Root, false)
	if err != nil {
		return nil, err
	}
	defer base.Close()
	return subRoot(base, id)
}

func (s Store) data(id string) (*os.Root, error) {
	vol, err := s.volume(id)
	if err != nil {
		return nil, err
	}
	defer vol.Close()
	return subRoot(vol, dataDir)
}

func (s Store) Create(id string) error {
	return s.create(context.Background(), id, nil)
}

func (s Store) create(ctx context.Context, id string, load func(*os.Root) error) error {
	if !volumeID.MatchString(id) {
		return ErrUnsafe
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	base, err := storageRoot(s.Root, true)
	if err != nil {
		return err
	}
	defer base.Close()
	return publish(ctx, base, id, false, func(tmp *os.Root) error {
		if err := mkdir(tmp, staged); err != nil {
			return err
		}
		dir := staged + "/" + dataDir
		if err := mkdir(tmp, dir); err != nil {
			return err
		}
		if load != nil {
			data, err := subRoot(tmp, dir)
			if err != nil {
				return err
			}
			defer data.Close()
			if err := load(data); err != nil {
				return err
			}
		}
		if err := syncDir(tmp, dir); err != nil {
			return err
		}
		return syncDir(tmp, staged)
	})
}

// Delete detaches the entire workspace before reclaiming any of its files.
// A crash can leave an intact original or a private retired tree, never a
// partially deleted workspace at a path that a runner can mount.
func (s Store) Delete(id string) error { return s.remove(id, false) }

// FinishDelete only reclaims a detached tree. An intact original is left
// untouched and reported as fs.ErrExist even if a prior intent was durable.
func (s Store) FinishDelete(id string) error { return s.remove(id, true) }

func (s Store) remove(id string, resume bool) error {
	if !volumeID.MatchString(id) {
		return ErrUnsafe
	}
	base, err := storageRoot(s.Root, false)
	if err != nil {
		return err
	}
	defer base.Close()
	retired := ".retired-" + id
	info, err := base.Lstat(id)
	switch {
	case err == nil:
		if !info.IsDir() {
			return ErrUnsafe
		}
		if resume {
			return fs.ErrExist
		}
		if err = absent(base, retired); err != nil {
			return err
		}
		if err = base.Rename(id, retired); err != nil {
			return err
		}
	case !errors.Is(err, fs.ErrNotExist):
		return err
	default:
		info, err = base.Lstat(retired)
		if errors.Is(err, fs.ErrNotExist) && resume {
			return syncDir(base, ".")
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return ErrUnsafe
		}
	}
	if err := syncDir(base, "."); err != nil {
		return err
	}
	if err := removeTree(base, retired); err != nil {
		return err
	}
	return syncDir(base, ".")
}

// publish builds one file or subtree privately on the destination filesystem.
// This is also used for an upload's first missing directory, so a failed Put
// cannot leave a partial parent hierarchy behind.
func publish(ctx context.Context, root *os.Root, dest string, replace bool, build func(*os.Root) error) (err error) {
	if !replace {
		if err := absent(root, dest); err != nil {
			return err
		}
	}
	name := ".stage-" + rand.Text()
	if err := mkdir(root, name); err != nil {
		return err
	}
	defer func() { err = errors.Join(err, removeTree(root, name)) }()
	tmp, err := subRoot(root, name)
	if err != nil {
		return err
	}
	defer tmp.Close()
	if err := build(tmp); err != nil {
		return err
	}
	if err := syncDir(tmp, "."); err != nil {
		return err
	}
	if !replace {
		if err := absent(root, dest); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := root.Rename(name+"/"+staged, dest); err != nil {
		return err
	}
	return syncDir(root, path.Dir(dest))
}

// Put atomically replaces one regular file. New files are private and an
// existing file retains its ordinary permission bits, including execute.
func (s Store) Put(id, name string, r io.Reader) error {
	vol, err := s.volume(id)
	if err != nil {
		return err
	}
	defer vol.Close()
	data, err := subRoot(vol, dataDir)
	if err != nil {
		return err
	}
	defer data.Close()
	first, old, err := lookup(data, name)
	if err != nil {
		return err
	}
	available, err := allowance(data, name, first, old, s.limit())
	if err != nil {
		return err
	}
	mode := fs.FileMode(0600)
	if old != nil {
		mode = old.Mode().Perm()
	}
	return publish(context.Background(), vol, dataDir+"/"+first, old != nil, func(tmp *os.Root) error {
		target := staged + strings.TrimPrefix(name, first)
		for i := range target {
			if target[i] == '/' {
				if err := mkdir(tmp, target[:i]); err != nil {
					return err
				}
			}
		}
		err := writeFile(tmp, target, mode, func(f *os.File) error {
			src := input{context.Background(), r}
			if n, err := io.Copy(f, io.LimitReader(src, available)); err != nil || n < available {
				return err
			}
			return requireEOF(src, ErrLimit)
		})
		if err != nil {
			return err
		}
		for dir := path.Dir(target); dir != "."; dir = path.Dir(dir) {
			if err := syncDir(tmp, dir); err != nil {
				return err
			}
		}
		// A long-running request must not publish through a changed path.
		now, current, err := lookup(data, name)
		if err != nil || now != first || (current != nil) != (old != nil) ||
			(old != nil && !os.SameFile(old, current)) {
			return ErrUnsafe
		}
		return nil
	})
}

func requireEOF(r io.Reader, extra error) error {
	var b [1]byte
	_, err := io.ReadFull(r, b[:])
	switch err {
	case io.EOF:
		return nil
	case nil:
		return extra
	default:
		return err
	}
}

func (s Store) Open(id, name string) (*os.File, error) {
	data, err := s.data(id)
	if err != nil {
		return nil, err
	}
	defer data.Close()
	_, info, err := lookup(data, name)
	if err != nil {
		return nil, err
	}
	if info == nil {
		return nil, fs.ErrNotExist
	}
	if info.Size() > s.limit() {
		return nil, ErrLimit
	}
	return openFile(data, name, info)
}

// List returns regular files in relative path order.
func (s Store) List(id string) ([]Entry, error) {
	data, err := s.data(id)
	if err != nil {
		return nil, err
	}
	defer data.Close()
	files := make([]Entry, 0)
	_, err = scan(context.Background(), data, math.MaxInt64, func(name string, info fs.FileInfo) error {
		if !info.IsDir() {
			files = append(files, Entry{Path: name, Size: info.Size()})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	slices.SortFunc(files, func(a, b Entry) int { return strings.Compare(a.Path, b.Path) })
	return files, nil
}

// Usage includes output written directly by a task, even above MaxBytes.
func (s Store) Usage(id string) (int64, error) {
	data, err := s.data(id)
	if err != nil {
		return 0, err
	}
	defer data.Close()
	used, err := scan(context.Background(), data, math.MaxInt64, nil)
	return used.bytes, err
}

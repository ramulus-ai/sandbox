// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// Resolve the existing prefix before comparing ancestors. A symlink can jump
// straight into a descendant of another root. A new host may be missing the
// destination directory (and one or more parents).
func resolvedPath(dir string) (string, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	var suffix string
	for {
		resolved, err := filepath.EvalSymlinks(dir)
		if err == nil {
			return filepath.Join(resolved, suffix), nil
		}
		if !errors.Is(err, fs.ErrNotExist) || filepath.Dir(dir) == dir {
			return "", err
		}
		suffix = filepath.Join(filepath.Base(dir), suffix)
		dir = filepath.Dir(dir)
	}
}

// Also compare inode identity on filesystems with case-insensitive aliases.
func separate(parent, other string) error {
	rel, err := filepath.Rel(parent, other)
	if err != nil || filepath.IsLocal(rel) {
		return ErrUnsafe
	}
	root, err := os.Stat(parent)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for {
		info, err := os.Stat(other)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err == nil && os.SameFile(root, info) {
			return ErrUnsafe
		}
		up := filepath.Dir(other)
		if up == other {
			return nil
		}
		other = up
	}
}

func (s Store) backups(snapshot string, create bool) (*os.Root, error) {
	if !snapshotID.MatchString(snapshot) || s.BackupRoot == "" || s.Root == "" {
		return nil, ErrUnsafe
	}
	data, err := resolvedPath(s.Root)
	if err != nil {
		return nil, err
	}
	backup, err := resolvedPath(s.BackupRoot)
	if err != nil {
		return nil, err
	}
	if err := separate(data, backup); err != nil {
		return nil, err
	}
	if err := separate(backup, data); err != nil {
		return nil, err
	}
	return storageRoot(s.BackupRoot, create)
}

// Snapshot saves a new immutable archive bound to snapshot. Read back and
// verify the staged ciphertext before making its name visible.
func (s Store) Snapshot(ctx context.Context, id, snapshot string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !volumeID.MatchString(id) {
		return ErrUnsafe
	}
	backups, err := s.backups(snapshot, true)
	if err != nil {
		return err
	}
	defer backups.Close()
	return publish(ctx, backups, snapshot, false, func(tmp *os.Root) error {
		err := writeFile(tmp, staged, 0600, func(f *os.File) error {
			return s.pack(ctx, id, snapshot, f)
		})
		if err != nil {
			return err
		}
		f, err := tmp.Open(staged)
		if err != nil {
			return err
		}
		defer f.Close()
		return s.unpack(ctx, snapshot, f, nil)
	})
}

// Restore can use the backup directory and key alone on a replacement host.
// The old volume and its metadata are never opened.
func (s Store) Restore(ctx context.Context, snapshot, newID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	backups, err := s.backups(snapshot, false)
	if err != nil {
		return err
	}
	defer backups.Close()
	info, err := backups.Lstat(snapshot)
	if err != nil {
		return err
	}
	f, err := openFile(backups, snapshot, info)
	if err != nil {
		return err
	}
	defer f.Close()
	return s.create(ctx, newID, func(root *os.Root) error {
		return s.unpack(ctx, snapshot, f, root)
	})
}

func (s Store) DeleteSnapshot(snapshot string) error {
	backups, err := s.backups(snapshot, false)
	if err != nil {
		return err
	}
	defer backups.Close()
	info, err := backups.Lstat(snapshot)
	if err != nil {
		return err
	}
	if !regular(info) {
		return ErrUnsafe
	}
	if err := backups.Remove(snapshot); err != nil {
		return err
	}
	return syncDir(backups, ".")
}

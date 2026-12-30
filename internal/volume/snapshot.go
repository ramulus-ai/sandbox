// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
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
	root, err := storageRoot(s.BackupRoot, create && s.CheckBackup == nil)
	if err == nil && s.CheckBackup != nil {
		if err = s.CheckBackup(root); err != nil {
			root.Close()
			return nil, err
		}
	}
	return root, err
}

// Snapshot saves a new immutable archive bound to snapshot. Read back and
// verify the staged ciphertext before making its name visible.
func (s Store) Snapshot(ctx context.Context, id, snapshot string) error {
	return s.snapshot(ctx, id, snapshot, nil)
}

func (s Store) snapshot(ctx context.Context, id, snapshot string, view *PinnedWorkspace) error {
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
			return s.pack(ctx, id, snapshot, f, view)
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
	return s.RestoreVerified(ctx, snapshot, newID, "")
}

// RestoreVerified binds a restore to an independently retained generation
// digest. Check the same stream that populates the unpublished workspace.
func (s Store) RestoreVerified(ctx context.Context, snapshot, newID, digest string) error {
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
		if digest == "" {
			return s.unpack(ctx, snapshot, f, root)
		}
		h := sha256.New()
		if err := s.unpack(ctx, snapshot, io.TeeReader(f, h), root); err != nil {
			return err
		}
		if hex.EncodeToString(h.Sum(nil)) != digest {
			return ErrArchive
		}
		return nil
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

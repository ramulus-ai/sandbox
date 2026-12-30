// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"encoding/hex"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"
)

// CheckSource runs under the admission lease. Reject preexisting cache
// paths instead of hiding or deleting user data. The caller binds only
// this verified subtree, read-only, for the duration of the job.
func (s Store) CheckSource(ctx context.Context, id, dir, lock, digest string, excluded []string) error {
	if dir != "." && !validPath(dir) || !validPath(lock) {
		return ErrUnsafe
	}
	root, err := s.data(id)
	if err != nil {
		return err
	}
	defer root.Close()
	_, err = scan(ctx, root, s.limit(), func(name string, _ fs.FileInfo) error {
		if (dir == "." || strings.HasPrefix(name, dir+"/")) && slices.Contains(excluded, path.Base(name)) {
			return ErrUnsafe
		}
		return nil
	})
	if err != nil {
		return err
	}
	f, err := s.Open(id, path.Join(dir, lock))
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	sum, err := copyDigest(ctx, io.Discard, f, info.Size())
	if err != nil {
		return err
	}
	if hex.EncodeToString(sum[:]) != digest {
		return ErrPrecondition
	}
	return nil
}

// PublishArtifacts is only called after confirmed container removal. Check
// the entire private output tree, including empty directories and links,
// before publishing even the first file. Nothing from a disposable build
// tree, cache or package store is ever part of a volume archive.
func (s Store) PublishArtifacts(ctx context.Context, scratch, id, dir string, artifacts []string) error {
	if !strings.HasPrefix(scratch, "env_") || !strings.HasPrefix(id, "vol_") ||
		dir != "." && !validPath(dir) {
		return ErrUnsafe
	}
	src, err := s.data(scratch)
	if err != nil {
		return err
	}
	defer src.Close()
	allowed := make(map[string]bool)
	for _, name := range artifacts {
		if !validPath(name) || !validPath(path.Join(dir, name)) {
			return ErrUnsafe
		}
		allowed[name] = false
		for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
			allowed[parent] = true
		}
	}
	_, err = scan(ctx, src, s.limit(), func(name string, info fs.FileInfo) error {
		if isDir, ok := allowed[name]; !ok || info.IsDir() != isDir {
			return ErrUnsafe
		}
		delete(allowed, name)
		return nil
	})
	if err != nil {
		return err
	}
	if len(allowed) != 0 {
		return fs.ErrNotExist
	}
	files := make([]*os.File, 0, len(artifacts))
	for _, name := range artifacts {
		f, err := s.Open(scratch, name)
		if err != nil {
			return err
		}
		defer f.Close()
		files = append(files, f)
	}
	for i, f := range files {
		if err := s.put(ctx, id, path.Join(dir, artifacts[i]), f, nil); err != nil {
			return err
		}
	}
	return nil
}

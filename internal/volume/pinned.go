// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"syscall"
)

// PinnedWorkspace holds an ordered inventory and the original open files.
// The caller drains all writers before pinning and may then admit only Put
// and PutRevision. Both publish a new inode, never editing an existing one.
type PinnedWorkspace struct {
	store   Store
	id      string
	entries []pinnedEntry
}

type pinnedEntry struct {
	name string
	info fs.FileInfo
	file *os.File
}

// Only a previously checked, still-open file can lose its single link when
// replaced. Path lookups and ordinary exports always require exactly one.
func unlinkedRegular(info fs.FileInfo) bool {
	return info.Mode().IsRegular() && info.Sys().(*syscall.Stat_t).Nlink == 0
}

var errPinLimit = errors.New("workspace exceeds pin budget")

// PinWorkspace returns nil, nil when the caller must keep the writer fence
// and stream a normal snapshot. A partial inventory can never be published.
func (s Store) PinWorkspace(ctx context.Context, id string, budget int) (*PinnedWorkspace, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root, err := s.data(id)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	view := &PinnedWorkspace{store: s, id: id}
	_, err = scan(ctx, root, s.limit(), func(name string, info fs.FileInfo) error {
		if len(view.entries) >= budget {
			return errPinLimit
		}
		entry := pinnedEntry{name: name, info: info}
		if !info.IsDir() {
			file, err := openFile(root, name, info)
			if err != nil {
				return err
			}
			entry.file = file
		}
		view.entries = append(view.entries, entry)
		return nil
	})
	if err != nil {
		view.Close()
		if errors.Is(err, errPinLimit) || errors.Is(err, syscall.EMFILE) || errors.Is(err, syscall.ENFILE) {
			return nil, nil
		}
		return nil, err
	}
	return view, nil
}

func (v *PinnedWorkspace) Entries() int { return len(v.entries) }

// Snapshot consumes the view, even if publication fails.
func (v *PinnedWorkspace) Snapshot(ctx context.Context, snapshot string) error {
	if v.id == "" {
		return fs.ErrClosed
	}
	defer v.Close()
	return v.store.snapshot(ctx, v.id, snapshot, v)
}

func (v *PinnedWorkspace) Close() {
	for _, e := range v.entries {
		if e.file != nil {
			e.file.Close()
		}
	}
	v.id, v.entries = "", nil
}

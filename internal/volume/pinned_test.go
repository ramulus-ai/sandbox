// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPinnedWorkspacePreservesOriginalFiles(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	body := strings.Repeat("x", 2*blockSize+1)
	must(t, s.Put(volID, "project/file", strings.NewReader(body)))
	must(t, s.Put(volID, "empty", strings.NewReader("")))
	before, err := os.Stat(filepath.Join(s.Path(volID), "project"))
	must(t, err)
	small, err := s.PinWorkspace(t.Context(), volID, 2)
	must(t, err)
	if small != nil {
		t.Fatal("opened a partial workspace")
	}
	view, err := s.PinWorkspace(t.Context(), volID, 3)
	must(t, err)
	if view == nil || view.Entries() != 3 {
		t.Fatal("missing entries")
	}
	defer view.Close()
	opened := view.entries[len(view.entries)-1].file
	for _, text := range []string{"second", "third"} {
		must(t, s.Put(volID, "project/file", strings.NewReader(text)))
	}
	must(t, s.Put(volID, "project/sub/new", strings.NewReader("after")))
	must(t, s.Put(volID, "empty", strings.NewReader("now full")))
	must(t, view.Snapshot(t.Context(), snapID))
	if _, err := opened.Stat(); !errors.Is(err, fs.ErrClosed) {
		t.Fatal("successful copy kept a file open")
	}
	if err := view.Snapshot(t.Context(), otherSnap); !errors.Is(err, fs.ErrClosed) {
		t.Fatal("reused consumed workspace")
	}
	digest, err := s.VerifySnapshot(t.Context(), snapID)
	must(t, err)
	must(t, s.RestoreVerified(t.Context(), snapID, envID, digest))
	if read(t, s, envID, "project/file") != body || read(t, s, envID, "empty") != "" ||
		read(t, s, volID, "project/file") != "third" {
		t.Fatal("mixed workspace versions")
	}
	after, err := os.Stat(filepath.Join(s.Path(envID), "project"))
	must(t, err)
	if !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("directory timestamp changed")
	}
	children(t, filepath.Join(s.Path(envID), "project"), "file")
}

func TestPinnedWorkspaceClosesOnFailure(t *testing.T) {
	for _, scenario := range []string{"canceled", "linked", "modified", "closed", "unsafe-before"} {
		t.Run(scenario, func(t *testing.T) {
			s := newStore(t)
			must(t, s.Create(volID))
			must(t, s.Put(volID, "one", strings.NewReader("original")))
			path := filepath.Join(s.Path(volID), "one")
			link := filepath.Join(s.Path(volID), "two")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if scenario == "unsafe-before" {
				must(t, os.Link(path, link))
				if v, err := s.PinWorkspace(ctx, volID, 2); v != nil || !errors.Is(err, ErrUnsafe) {
					t.Fatal("accepted a hard link")
				}
				return
			}
			view, err := s.PinWorkspace(ctx, volID, 1)
			must(t, err)
			defer view.Close()
			file := view.entries[0].file
			switch scenario {
			case "canceled":
				cancel()
			case "linked":
				must(t, os.Link(path, link))
			case "modified":
				must(t, os.WriteFile(path, []byte("modified length"), 0600))
			case "closed":
				view.Close()
			}
			wantError(t, view.Snapshot(ctx, snapID))
			if _, err := file.Stat(); !errors.Is(err, fs.ErrClosed) {
				t.Fatal("failed copy retained a descriptor")
			}
			if _, err := os.Lstat(filepath.Join(s.BackupRoot, snapID)); !errors.Is(err, fs.ErrNotExist) {
				t.Fatal("published invalid view")
			}
		})
	}
}

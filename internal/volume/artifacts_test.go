// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArtifactsRejectInvalidOutputBeforePublication(t *testing.T) {
	for _, problem := range []string{"missing", "additional", "extra directory", "symbolic link", "hard link", "over quota"} {
		t.Run(problem, func(t *testing.T) {
			s := newStore(t)
			must(t, s.Create(volID))
			must(t, s.Create(envID))
			must(t, s.Put(volID, "app/dist/first", strings.NewReader("old")))
			must(t, s.Put(envID, "dist/first", strings.NewReader("new")))
			dir := filepath.Join(s.Path(envID), "dist")
			switch problem {
			case "symbolic link":
				must(t, os.Symlink("first", filepath.Join(dir, "second")))
			case "hard link":
				must(t, os.Link(filepath.Join(dir, "first"), filepath.Join(dir, "second")))
			case "missing":
				// The second declared output was never produced.
			default:
				must(t, s.Put(envID, "dist/second", strings.NewReader("another")))
				switch problem {
				case "additional":
					must(t, s.Put(envID, "node_modules/extra", strings.NewReader("ignored")))
				case "extra directory":
					must(t, os.Mkdir(filepath.Join(dir, ".cache"), 0700))
				case "over quota":
					s.MaxBytes = 4
				}
			}
			wantError(t, s.PublishArtifacts(t.Context(), envID, volID, "app", []string{"dist/first", "dist/second"}))
			if read(t, s, volID, "app/dist/first") != "old" {
				t.Fatal("published before validating all outputs")
			}
			children(t, filepath.Join(s.Path(volID), "app", "dist"), "first")
			must(t, s.Snapshot(t.Context(), volID, snapID))
		})
	}
}

// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"path/filepath"
	"testing"

	"github.com/ramulus-ai/sandbox/internal/node"
)

func TestRuntimeSelectionFailsClosed(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing-policy.json")
	for _, tc := range []struct{ mode, policy string }{
		{"hardware", ""}, {"hardware", "relative.json"}, {"hardware", missing},
		{"dedicated", missing}, {"unknown", ""}, {"", ""},
	} {
		c := node.Config{Runtime: tc.mode}
		err := launch(t.Context(), c, tc.policy)
		if err == nil {
			t.Fatal("accepted invalid runtime selection")
		}
		if tc.mode != "hardware" && err.Error() != "invalid runtime or hardware configuration" {
			t.Fatal("invoked a backend on invalid configuration")
		}
	}
}

func TestStorageSelectionFailsClosed(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "store")
	c := node.Config{Runtime: "dedicated", StateDir: filepath.Join(base, "journal")}
	valid := storeFlags{root: root, project: "p", location: "local", requested: true}
	for _, selection := range []storeFlags{
		{requested: true}, {project: "p"}, {root: root, project: "p"}, {root: root, location: "local"},
		{root: "relative", project: "p", location: "local"}, {root: c.StateDir, project: "p", location: "local"},
		{root: base, project: "p", location: "local"}, {root: filepath.Join(c.StateDir, "subdir"), project: "p", location: "local"},
	} {
		if err := configure(t.Context(), c, "", selection); err == nil || err.Error() != "storage requires a dedicated runtime and complete store configuration" {
			t.Fatal("incomplete or overlapping storage configuration reached a runtime")
		}
	}
	if err := configure(t.Context(), c, "", valid); err == nil {
		t.Fatal("missing store accepted")
	}
	c.Runtime = "hardware"
	if err := configure(t.Context(), c, "/policy", valid); err == nil || err.Error() != "storage requires a dedicated runtime and complete store configuration" {
		t.Fatal("hardware must reject storage")
	}
}

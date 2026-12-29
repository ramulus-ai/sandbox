// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestInterruptedDeletion(t *testing.T) {
	for _, point := range []string{"before-rename", "after-rename", "after-purge"} {
		t.Run(point, func(t *testing.T) {
			cfg := config(t)
			f := setup(t, cfg, new(testEngine))
			id := f.volume()
			path := "volumes/" + id
			f.request("PUT", path+"/file?path=draft", "draft-001", "keep", 200)
			token := field(f.post("credentials", "device-001", fmt.Sprintf(`{"name":"tablet","ttlSeconds":600,"volumeId":%q}`, id), 201), "token")
			f.mu.Lock()
			v := f.db.Volumes[id]
			v.State, v.DeletePending = "recovery", true
			op := &receipt{Operation: Operation{ID: "op_" + random(16), Action: "volume.delete", ResourceID: id, State: "running", CreatedAt: now()}, Actor: "admin"}
			f.db.Receipts[op.ID] = op
			err := f.save()
			f.mu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			if err := f.Close(); err != nil {
				t.Fatal(err)
			}

			live := filepath.Dir(f.store.Path(id))
			retired := filepath.Join(f.store.Root, ".retired-"+id)
			switch point {
			case "after-rename":
				if err := os.Rename(live, retired); err != nil {
					t.Fatal(err)
				}
				if err := os.Remove(filepath.Join(retired, "data", "draft")); err != nil {
					t.Fatal(err)
				}
			case "after-purge":
				if err := f.store.Delete(id); err != nil {
					t.Fatal(err)
				}
			}
			g := setup(t, cfg, new(testEngine))
			if field(g.get("operations/"+op.ID, 200), "state") != "interrupted" {
				t.Fatal("uncertain operation silently completed")
			}
			if _, err := os.Lstat(retired); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("retired data remains: %v", err)
			}
			if point == "before-rename" {
				g.token = token
				if field(g.get(path, 200), "state") != "stopped" || g.get(path+"/file?path=draft", 200) != "keep" {
					t.Fatal("uncommitted delete was replayed")
				}
			} else {
				g.get(path, 404)
				g.token = token
				g.get("info", 401)
			}
		})
	}
}

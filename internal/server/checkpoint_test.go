// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

func TestStoppedGenerationRecovery(t *testing.T) {
	cfg := config(t)
	cfg.BackupDir = t.TempDir()
	engine := new(testEngine)
	f := setup(t, cfg, engine)
	v := f.volume()
	data := "synthetic body\x00\x00"
	f.request("PUT", "volumes/"+v+"/file?path=before", "write-0001", data, 200)
	snap := field(f.post("volumes/"+v+"/snapshots", "snapshot-01", "{}", 201), "id")
	jobBody := fmt.Sprintf(`{"volumeId":%q,"command":["build"]}`, v)
	job := f.post("jobs", "launch-01", jobBody, 202)
	f.wait(field(job, "id"), "succeeded")
	c := f.post("credentials", "device-001", `{"name":"old","ttlSeconds":600}`, 201)
	other := f.post("credentials", "device-002", `{"name":"other","ttlSeconds":600}`, 201)
	f.post("credentials/"+field(c, "id")+"/revoke", "revoke-001", "{}", 200)
	f.mu.Lock()
	for range 512 {
		key := id("op")
		f.db.Receipts[key] = &receipt{Operation: Operation{ID: key, CreatedAt: now(), State: "succeeded"}}
	}
	f.mu.Unlock()
	f.post("volumes/"+v+"/stop", "stop-last", "{}", 200)
	gen := filepath.Join(t.TempDir(), "generation")
	if _, err := Checkpoint(t.Context(), cfg, gen); err == nil {
		t.Fatal("read a live generation")
	}
	admin := f.token
	f.Close()
	report, err := Checkpoint(t.Context(), cfg, gen)
	if err != nil {
		t.Fatal(err)
	}
	if report.CatalogVersion != 1 || report.Volumes != 1 || report.Results != 1 || report.Snapshots != 1 || report.ColdReceipts == 0 || report.Point.IsZero() || report.Revision == 0 {
		t.Fatalf("report %+v", report)
	}
	items, err := os.ReadDir(gen)
	if err != nil || len(items) != 3 {
		t.Fatal("wrong generation contents")
	}
	var workspace string
	for _, entry := range items {
		b, err := os.ReadFile(filepath.Join(gen, entry.Name()))
		if err != nil || !bytes.HasPrefix(b, []byte("RSVOL001")) || bytes.Contains(b, []byte(data)) || bytes.Contains(b, []byte(admin)) ||
			bytes.Contains(b, []byte("launch-01")) || bytes.Contains(b, []byte(v)) {
			t.Fatal("generation contains plaintext")
		}
		if entry.Name() != catalog && entry.Name() != snap {
			workspace = entry.Name()
		}
	}
	if _, err := Checkpoint(t.Context(), cfg, gen); err == nil {
		t.Fatal("overwrote generation")
	}
	next := config(t)
	next.KeyFile = filepath.Join(cfg.DataDir, "recovery.key")
	recovery, err := RestoreCheckpoint(t.Context(), next, gen, report.CatalogSHA256, "")
	if err != nil {
		t.Fatal(err)
	}
	if recovery.CatalogVersion != 1 || recovery.DevicesDisabled != 2 || recovery.Results != 1 || recovery.ColdReceipts != report.ColdReceipts || recovery.Revision != report.Revision {
		t.Fatal("incomplete recovery")
	}
	if _, err := RestoreCheckpoint(t.Context(), next, gen, report.CatalogSHA256, ""); err == nil {
		t.Fatal("overwrote live state")
	}
	if _, err := Checkpoint(t.Context(), next, filepath.Join(t.TempDir(), "full-again")); err != nil {
		t.Fatalf("checkpoint before first start after full restore: %v", err)
	}
	g := setup(t, next, engine)
	freshAdmin := g.token
	for _, old := range []string{admin, field(c, "token"), field(other, "token")} {
		g.token = old
		g.get("info", 401)
	}
	g.token = freshAdmin
	if got := g.get("volumes/"+v+"/file?path=before", 200); got != data {
		t.Error("lost original bytes")
	}
	if got := field(g.get("jobs/"+field(job, "id"), 200), "stdout"); got != "built" {
		t.Error("lost result")
	}
	if g.post("jobs", "launch-01", jobBody, 202) != job || engine.runs.Load() != 1 {
		t.Error("replayed job")
	}
	if got := g.volume(); got != v {
		t.Error("lost creation key")
	}
	if field(g.get("operations/by-key/stop-last", 200), "state") != "succeeded" {
		t.Error("lost warm key")
	}
	copyID := field(g.post("snapshots/"+snap+"/restore", "copy-old", `{"name":"copy"}`, 201), "id")
	if g.get("volumes/"+copyID+"/file?path=before", 200) != data {
		t.Error("lost retained snapshot")
	}
	single := config(t)
	single.KeyFile = next.KeyFile
	one, err := RestoreCheckpoint(t.Context(), single, gen, report.CatalogSHA256, v)
	if err != nil {
		t.Fatal(err)
	}
	if one.Results != 0 || one.ColdReceipts != 0 || one.Snapshots != 0 {
		t.Fatal("single-volume restore included control state")
	}
	summary, err := Diagnostics(single.DataDir)
	if err != nil || summary.NextCatalogVersion != 1 || summary.HotReceipts != 0 || summary.ColdReceipts != 0 || summary.Results != 0 {
		t.Fatalf("offline single-volume diagnostics before first start: %+v, %v", summary, err)
	}
	if _, err := Checkpoint(t.Context(), single, filepath.Join(t.TempDir(), "single-again")); err != nil {
		t.Fatalf("checkpoint before first start after single-volume restore: %v", err)
	}
	h := setup(t, single, engine)
	if len(h.db.Volumes) != 1 || len(h.db.Credentials) != 0 || len(h.db.Receipts) != 0 {
		t.Fatal("reused authority")
	}
	for id := range h.db.Volumes {
		if id == v || h.get("volumes/"+id+"/file?path=before", 200) != data || h.get("volumes/"+id+"/file?path=report", 200) != "ok" {
			t.Error("wrong single-volume generation")
		}
	}
	for _, kind := range []string{"wrong-key", "wrong-digest", "damaged"} {
		t.Run(kind, func(t *testing.T) {
			bad := config(t)
			bad.KeyFile = next.KeyFile
			digest := report.CatalogSHA256
			switch kind {
			case "wrong-key":
				bad.KeyFile = filepath.Join(t.TempDir(), "wrong")
				if err := atomicWrite(bad.KeyFile, []byte(random(32))); err != nil {
					t.Fatal(err)
				}
			case "wrong-digest":
				digest = strings.Repeat("0", 64)
			case "damaged":
				if err := os.Truncate(filepath.Join(gen, workspace), 42); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := RestoreCheckpoint(t.Context(), bad, gen, digest, ""); err == nil {
				t.Fatal("accepted invalid generation")
			}
			if s, err := Open(bad, engine); err == nil {
				s.Close()
				t.Fatal("opened partial restore")
			}
		})
	}
}

func TestCheckpointRejectsUnknownWriterAndIncompleteHistory(t *testing.T) {
	cfg := config(t)
	e := new(testEngine)
	f := setup(t, cfg, e)
	e.blocked.Store(true)
	run := f.post("jobs", "write-a1", `{"command":["build"]}`, 202)
	f.wait(field(run, "id"), "recovery")
	f.Close()
	if _, err := Checkpoint(t.Context(), cfg, filepath.Join(t.TempDir(), "active")); err == nil {
		t.Fatal("included unconfirmed writer")
	}
	e.blocked.Store(false)
	f = setup(t, cfg, e)
	f.Close()
	r := receipt{Operation: Operation{ID: id("op"), State: "succeeded"}, KeyHash: random(32)}
	if err := atomicWrite(filepath.Join(cfg.DataDir, "receipts", r.ID), encode(r)); err != nil {
		t.Fatal(err)
	}
	if _, err := Checkpoint(context.Background(), cfg, filepath.Join(t.TempDir(), "bad")); err == nil {
		t.Fatal("accepted missing cold key index")
	}
}

func TestCheckpointWorkspaceWorkers(t *testing.T) {
	for _, scenario := range []string{"success", "error", "canceled"} {
		t.Run(scenario, func(t *testing.T) {
			store := volume.Store{Root: t.TempDir(), BackupRoot: t.TempDir(), Key: []byte(random(16))}
			volumes := map[string]*Volume{}
			for range 5 {
				vol := id("vol")
				if err := store.Create(vol); err != nil {
					t.Fatal(err)
				}
				if err := store.Put(vol, "file", strings.NewReader(vol)); err != nil {
					t.Fatal(err)
				}
				volumes[vol] = &Volume{ID: vol}
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			entered := make(chan struct{}, len(volumes))
			release := make(chan struct{})
			var calls, active atomic.Int32
			var exceeded atomic.Bool
			store.WorkspaceRoot = func(vol string) (string, error) {
				if active.Add(1) > 2 {
					exceeded.Store(true)
				}
				defer active.Add(-1)
				call := calls.Add(1)
				if call <= 2 {
					entered <- struct{}{}
					select {
					case <-release:
					case <-ctx.Done():
						return "", ctx.Err()
					}
					if scenario == "error" {
						return "", errSlot
					}
				}
				return store.Root, nil
			}
			m := inventory{Workspaces: map[string]string{}, Objects: map[string]string{}}
			done := make(chan error, 1)
			go func() { done <- m.captureWorkspaces(ctx, volumes, store, nil) }()
			for range 2 {
				select {
				case <-entered:
				case <-ctx.Done():
					t.Fatal("workspace copies did not overlap")
				case err := <-done:
					t.Fatalf("copy returned before both workers started: %v", err)
				}
			}
			if scenario == "canceled" {
				cancel()
			}
			close(release)
			err := <-done
			if active.Load() != 0 || exceeded.Load() {
				t.Fatal("workspace worker escaped the bound or the fence")
			}
			if scenario != "success" {
				want := errSlot
				if scenario == "canceled" {
					want = context.Canceled
				}
				if !errors.Is(err, want) || len(m.Workspaces) != 0 || len(m.Objects) != 0 || calls.Load() != 2 {
					t.Fatalf("unexpected work after failure: %v, calls=%d", err, calls.Load())
				}
				if entries, err := os.ReadDir(store.BackupRoot); err != nil || len(entries) != 0 {
					t.Fatal("unreleased workspace staging")
				}
				return
			}
			if err != nil || len(m.Workspaces) != len(volumes) || len(m.Objects) != len(volumes) {
				t.Fatalf("incomplete generation: %v", err)
			}
			for vol := range volumes {
				name := m.Workspaces[vol]
				digest, err := store.VerifySnapshot(ctx, name)
				if err != nil || digest == "" || digest != m.Objects[name] {
					t.Fatalf("missing published readback: %v", err)
				}
			}
		})
	}
}

// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestLiveCheckpointWaitsForAutomaticCopy(t *testing.T) {
	cfg := checkpointContractConfig(t)
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	started := make(chan struct{})
	release := make(chan struct{})
	var unblock, once sync.Once
	defer unblock.Do(func() { close(release) })
	check := f.store.CheckBackup
	f.mu.Lock()
	f.store.CheckBackup = func(root *os.Root) error {
		once.Do(func() {
			close(started)
			<-release
		})
		return check(root)
	}
	f.mu.Unlock()
	swept := make(chan struct{})
	go func() {
		defer close(swept)
		f.sweep()
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("automatic copy did not start")
	}
	backup := startContractCheckpoint(t, f.Server, contractGeneration)
	deadline := time.Now().Add(3 * time.Second)
	for {
		if paused, phase := f.contractCheckpointStatus(); paused && phase == draining {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("checkpoint did not wait for the sweep")
		}
		time.Sleep(5 * time.Millisecond)
	}
	f.expectCheckpointBusy("volumes/"+v+"/stop", "later-stop", "{}")
	unblock.Do(func() { close(release) })
	<-swept
	r, err := backup.wait(t, 10*time.Second)
	if err != nil || r.Snapshots != 1 || r.Volumes != 1 {
		t.Fatalf("automatic copy was not included: %+v, %v", r, err)
	}
}

func TestLiveCheckpointCopyKeepsFrozenHistory(t *testing.T) {
	cfg := checkpointContractConfig(t)
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	f.request("PUT", "volumes/"+v+"/file?path=notes", "write-first", "stable", 200)
	cred := f.post("credentials", "tablet-id", `{"name":"tablet","ttlSeconds":600}`, 201)
	device := *f
	device.token = field(cred, "token")
	device.get("volumes", 200)

	// Hold the exact cut between capturing state and copying immutable files.
	// Saturate the hot tier so the next receipt would normally move 64 records.
	f.mu.Lock()
	for len(f.db.Receipts) < 512 {
		key := id("op")
		f.db.Receipts[key] = &receipt{Operation: Operation{ID: key, State: "succeeded", CreatedAt: now()}}
	}
	err := f.save()
	f.checkpoint.phase, f.checkpoint.done = draining, make(chan struct{})
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		close(f.checkpoint.done)
		f.checkpoint = checkpointState{}
		f.mu.Unlock()
	}()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	db, point, err := f.waitForWriters(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if paused, phase := f.contractCheckpointStatus(); !paused || phase != copying {
		t.Fatal("missing copy status")
	}
	f.sweep()
	if got := f.get("volumes/"+v+"/file?path=notes", 200); got != "stable" {
		t.Fatal("read failed")
	}
	f.expectCheckpointBusy("volumes/"+v+"/snapshots", "late-copy", "{}")
	f.request("PUT", "volumes/"+v+"/file?path=notes", "late-write", "changed", 429)
	f.get("operations/by-key/late-write", 404)
	f.post("credentials/"+field(cred, "id")+"/revoke", "during-copy", "{}", 200)
	device.get("volumes", 401)
	f.get("operations/by-key/during-copy", 200)
	if field(f.post("volumes", "create-001", `{"name":"persist"}`, 201), "id") != v {
		t.Fatal("receipt replay lost")
	}
	gen := filepath.Join(cfg.BackupDir, contractGeneration)
	report, err := writeGeneration(ctx, cfg, gen, db, point, point, nil)
	if err != nil || report.ColdReceipts != 0 || report.Snapshots != 0 {
		t.Fatalf("history changed during copy: %+v %v", report, err)
	}
	next := config(t)
	next.KeyFile = filepath.Join(cfg.DataDir, "recovery.key")
	if _, err := RestoreCheckpoint(ctx, next, gen, report.CatalogSHA256, ""); err != nil {
		t.Fatal(err)
	}
	g := setup(t, next, new(testEngine))
	g.get("operations/by-key/during-copy", 404)
	g.get("operations/by-key/write-first", 200)
	g.token = device.token
	g.get("volumes", 401)
}

func TestLiveCheckpointFailureRetainsPreviousPoint(t *testing.T) {
	cfg := checkpointContractConfig(t)
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	r, err := f.LiveCheckpoint(t.Context(), contractGeneration)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(cfg.BackupDir, storeMarker)
	if err = os.Rename(marker, marker+".offline"); err != nil {
		t.Fatal(err)
	}
	name := "checkpoint-" + random(16)
	bad, err := f.LiveCheckpoint(t.Context(), name)
	if !errors.Is(err, errTarget) || bad.CatalogSHA256 != "" {
		t.Fatalf("accepted missing backup marker: %v", err)
	}
	if _, err = os.Stat(filepath.Join(cfg.BackupDir, name)); !os.IsNotExist(err) {
		t.Fatal("created a generation without a target")
	}
	var u struct {
		Operator struct {
			LastCheckpointPoint  time.Time
			LastCheckpointFailed bool
			Checkpoint           struct{ Count, Errors int }
		}
	}
	body := f.get("usage", 200)
	if json.Unmarshal([]byte(body), &u) != nil || !u.Operator.LastCheckpointFailed || !u.Operator.LastCheckpointPoint.Equal(r.Point) || u.Operator.Checkpoint.Count != 2 || u.Operator.Checkpoint.Errors != 1 {
		t.Fatal("failure hid the previous recovery point")
	}
	if strings.Contains(body, r.CatalogSHA256) || strings.Contains(body, cfg.BackupDir) || strings.Contains(body, contractGeneration) {
		t.Fatal("diagnostics exposed generation details")
	}
	if err = os.Rename(marker+".offline", marker); err != nil {
		t.Fatal(err)
	}
	f.post("volumes/"+v+"/stop", "again-stop", "{}", 200)
	if _, err = f.LiveCheckpoint(t.Context(), name); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(f.get("usage", 200), `"lastCheckpointFailed":false`) {
		t.Fatal("failure did not clear")
	}
}

func TestLiveCheckpointStopsOnShutdownAndUnconfirmedCleanup(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		cfg := checkpointContractConfig(t)
		engine := new(testEngine)
		f := setup(t, cfg, engine)
		job, backup := f.drainHeldJob(engine)
		if shutdown {
			if err := f.Close(); err != nil {
				t.Fatal(err)
			}
		} else {
			engine.blocked.Store(true)
			f.post("jobs/"+field(job, "id")+"/cancel", "stop-hold", "{}", 200)
		}
		if r, err := backup.wait(t, 5*time.Second); err == nil || r.CatalogSHA256 != "" {
			t.Fatal("accepted an unsettled checkpoint")
		}
		if _, err := os.Stat(filepath.Join(cfg.BackupDir, contractGeneration)); !os.IsNotExist(err) {
			t.Fatal("unexpected generation")
		}
	}
}

func TestLiveCheckpointRefreshesAdmission(t *testing.T) {
	for _, scenario := range []string{"expired", "capacity", "detached", "missing-marker"} {
		t.Run(scenario, func(t *testing.T) {
			f, disks, _ := guarded(t)
			spool := filepath.Join(f.cfg.DataDir, "spool")
			d := disks[spool]
			d.blockSize = 4096
			disks[spool] = d
			backup := f.cfg.BackupDir
			marker := filepath.Join(backup, storeMarker)
			previous, err := f.LiveCheckpoint(t.Context(), contractGeneration)
			if err != nil {
				t.Fatal(err)
			}
			before := f.guard.target.Load()
			generation := "checkpoint-" + random(16)
			inspect := f.guard.inspect
			// Inject the change only once the catalog exists, after the first
			// marker and capacity checks. No wall-clock sleeps are needed.
			f.guard.inspect = func(path string) (disk, error) {
				d, err := inspect(path)
				if path == backup {
					if _, e := os.Stat(filepath.Join(backup, generation, catalog)); e == nil {
						switch scenario {
						case "expired":
							f.guard.target.Store(&destination{checked: now().Add(-91 * time.Second), online: true})
						case "capacity":
							d.available = reserveBytes + f.guard.archiveSize() - 1
						case "detached":
							d.source = "other:/backup"
						case "missing-marker":
							if err := os.Remove(marker); err != nil && !os.IsNotExist(err) {
								t.Fatal(err)
							}
						}
					}
				}
				return d, err
			}
			report, err := f.LiveCheckpoint(t.Context(), generation)
			f.guard.inspect = inspect
			if scenario == "detached" || scenario == "missing-marker" {
				if !errors.Is(err, errTarget) || f.backupOnline() || f.backupWritable() ||
					report.CatalogSHA256 != "" || !f.checkpoint.verifiedPoint.Equal(previous.Point) {
					t.Fatalf("failed destination check reused previous evidence or point: %v", err)
				}
			} else {
				if err != nil || !f.backupOnline() || f.guard.target.Load() == before ||
					f.backupWritable() != (scenario == "expired") || !report.Point.Equal(f.checkpoint.verifiedPoint) {
					t.Fatalf("expected final capacity and target observation: %v", err)
				}
			}
			status := 503
			if scenario == "expired" {
				status = 201
			}
			f.post("volumes", "after-checkpoint", `{"name":"after"}`, status)
		})
	}
}

func TestLiveCheckpointDropsUnconfirmedTarget(t *testing.T) {
	for _, scenario := range []string{"key-changed", "unreachable", "partial-generation"} {
		t.Run(scenario, func(t *testing.T) {
			f, disks, _ := guarded(t)
			spool := filepath.Join(f.cfg.DataDir, "spool")
			d := disks[spool]
			d.blockSize = 4096
			disks[spool] = d
			previous, err := f.LiveCheckpoint(t.Context(), contractGeneration)
			if err != nil {
				t.Fatal(err)
			}
			if !f.backupWritable() {
				t.Fatal("expected a confirmed destination")
			}
			name := "checkpoint-" + random(16)
			switch scenario {
			case "key-changed":
				if err := os.WriteFile(f.cfg.KeyFile, []byte(random(32)+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
			case "unreachable":
				if err := os.Rename(f.cfg.BackupDir, filepath.Join(t.TempDir(), "detached")); err != nil {
					t.Fatal(err)
				}
			case "partial-generation":
				if err := os.Mkdir(filepath.Join(f.cfg.BackupDir, name), 0700); err != nil {
					t.Fatal(err)
				}
			}
			report, err := f.LiveCheckpoint(t.Context(), name)
			if err == nil || report.CatalogSHA256 != "" || f.backupOnline() || f.backupWritable() ||
				!f.checkpoint.verifiedPoint.Equal(previous.Point) {
				t.Fatalf("expected an unconfirmed target and retained recovery point after %s", scenario)
			}
			f.post("volumes", "after-failure", `{"name":"after"}`, 503)
			if scenario == "partial-generation" {
				f.probeDestination()
				f.post("volumes", "after-probe", `{"name":"after"}`, 201)
			}
		})
	}
}

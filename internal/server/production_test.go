// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestQuotaAndMountEvidence(t *testing.T) {
	cfg := config(t)
	cfg.Limits.Volumes, cfg.Limits.Concurrent = 1, 1
	p := policy(cfg, map[string]int{})
	d := disk{kind: "ext4", dev: 2, source: "/dev/test", bytes: 1 << 30, inodes: 65536}
	good := d
	p.inspect = func(path string) (disk, error) {
		if path == cfg.DataDir {
			return disk{dev: 1}, nil
		}
		if path == p.slot(2) {
			return d, nil
		}
		slot := good
		slot.dev = 3
		return slot, nil
	}
	if err := p.loadSlots(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*disk){
		func(d *disk) { d.dev = 1 }, func(d *disk) { d.dev = 3 }, func(d *disk) { d.bytes++ },
		func(d *disk) { d.inodes = 100001 }, func(d *disk) { d.inodes = 0 }, func(d *disk) { d.source = "" },
		func(d *disk) { d.kind = "overlay" },
	} {
		d = good
		change(&d)
		if err := p.loadSlots(); err == nil {
			t.Errorf("accepted %+v", d)
		}
	}
	line := "101 17 0:32 / /protected rw,relatime - nfs4 vault:/sandbox rw"
	if mountSource(line, "/protected", "nfs4") != "vault:/sandbox" {
		t.Fatal("failed to parse trusted source")
	}
	for _, table := range []string{
		line + "\n" + line, strings.Replace(line, "/protected", "/elsewhere", 1), strings.Replace(line, " / ", " /sub ", 1),
		line + "\n" + strings.Replace(line, "/protected", "/protected/unrelated", 1), strings.Replace(line, "nfs4", "ext4", 1),
	} {
		if mountSource(table, "/protected", "nfs4") != "" {
			t.Errorf("ambiguous mount %q", table)
		}
	}
	if pinnedImage.MatchString("alpine:latest") || !pinnedImage.MatchString("alpine@sha256:"+strings.Repeat("0", 64)) {
		t.Error("image pinning")
	}
}

// Synthetic statfs evidence drives the same admission and storage paths on
// development machines. No filesystem, quota or daemon configuration changes.
func guarded(t *testing.T) (*fixture, map[string]disk, *testEngine) {
	t.Helper()
	cfg := config(t)
	cfg.BackupDir = t.TempDir()
	cfg.BackupSource = "vault:/sandbox"
	cfg.Limits.Volumes, cfg.Limits.Concurrent = 2, 1
	e := new(testEngine)
	f := setup(t, cfg, e)
	f.mu.Lock()
	defer f.mu.Unlock()
	cfg.KeyFile = filepath.Join(cfg.DataDir, "recovery.key")
	f.cfg.KeyFile = cfg.KeyFile
	f.db.Placements = map[string]int{}
	p := policy(cfg, f.db.Placements)
	disks := map[string]disk{}
	state := disk{dev: 1, available: 10 << 30, free: 50000}
	disks[cfg.DataDir], disks[filepath.Join(cfg.DataDir, "spool")] = state, state
	info, err := os.Stat(cfg.BackupDir)
	if err != nil {
		t.Fatal(err)
	}
	disks[cfg.BackupDir] = disk{dev: uint64(info.Sys().(*syscall.Stat_t).Dev), kind: "nfs4", source: cfg.BackupSource, available: 10 << 30, free: 50000}
	for n := 1; n <= p.count(); n++ {
		if err := os.Mkdir(p.slot(n), 0700); err != nil {
			t.Fatal(err)
		}
		disks[p.slot(n)] = disk{dev: uint64(n + 1), kind: "ext4", source: "/dev/test", bytes: 1 << 30, available: 800 << 20, inodes: 65536, free: 60000}
	}
	p.inspect = func(path string) (disk, error) { return disks[path], nil }
	p.memory = func() (uint64, error) { return 8192, nil }
	if err := p.loadSlots(); err != nil {
		t.Fatal(err)
	}
	f.guard = p
	f.store.WorkspaceRoot = p.root
	f.probeDestination()
	return f, disks, e
}

func TestWriterBudgetAndBackupRecovery(t *testing.T) {
	f, disks, e := guarded(t)
	v := f.volume()
	path := "volumes/" + v
	f.request("PUT", path+"/file?path=body", "write-001", "first", 200)
	since := now().Add(-9 * time.Minute)
	f.mu.Lock()
	f.db.Volumes[v].DirtySince = &since
	f.mu.Unlock()
	f.post("jobs", "bounded-1", fmt.Sprintf(`{"volumeId":%q,"timeoutSeconds":61,"command":["build"]}`, v), 503)
	if e.runs.Load() != 0 {
		t.Fatal("accepted job crossing protection window")
	}
	old := now().Add(-11 * time.Minute)
	f.mu.Lock()
	f.db.Volumes[v].DirtySince = &old
	f.mu.Unlock()
	f.request("PUT", path+"/file?path=body", "write-002", "second", 503)
	if f.get(path+"/file?path=body", 200) != "first" {
		t.Fatal("unsafe overwrite")
	}
	f.get(path+"/export", 200)
	f.sweep()
	f.request("PUT", path+"/file?path=body", "write-003", "third", 200)
	snap := field(f.post(path+"/snapshots", "snapshot-01", "{}", 201), "id")
	if err := os.Truncate(filepath.Join(f.cfg.BackupDir, snap), 40); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.db.Snapshots[snap].VerifiedAt = &old
	f.mu.Unlock()
	f.sweep()
	if !f.db.Snapshots[snap].Invalid || f.db.Volumes[v].BackupError != "" || f.db.Volumes[v].LastBackupAt == nil {
		t.Fatal("corrupt copy was neither isolated nor replaced")
	}
	d := disks[f.cfg.BackupDir]
	d.source = "other:/sandbox"
	disks[f.cfg.BackupDir] = d
	f.sweep()
	f.request("PUT", path+"/file?path=body", "write-004", "fourth", 503)
	f.post(path+"/snapshots", "snapshot-02", "{}", 503)
	if f.get(path+"/file?path=body", 200) != "third" {
		t.Fatal("lost safe reads")
	}
	d.source = f.cfg.BackupSource
	disks[f.cfg.BackupDir] = d
	f.sweep()
	f.request("PUT", path+"/file?path=body", "write-005", "fifth", 200)
	if err := os.Rename(f.cfg.KeyFile, f.cfg.KeyFile+".offline"); err != nil {
		t.Fatal(err)
	}
	f.sweep()
	f.post(path+"/snapshots", "snapshot-03", "{}", 503)
	f.get(path+"/files", 200)
}

func TestProductionExhaustionAndDiagnostics(t *testing.T) {
	f, disks, e := guarded(t)
	v := f.volume()
	path := "volumes/" + v
	spool := filepath.Join(f.cfg.DataDir, "spool")
	safe := disks[spool]
	for i, d := range []disk{{available: 1 << 30, free: 1}, {available: reserveBytes, free: 50000}} {
		disks[spool] = d
		f.request("PUT", path+"/file?path=body", fmt.Sprintf("protect-%d", i), "private content", 429)
		f.get(path+"/files", 200)
	}
	disks[spool] = safe
	r := httptest.NewRequest("GET", "/v1/"+path+"/export", nil)
	r.Header.Set("Authorization", "Bearer "+f.token)
	release, ok := f.reserveTransfer(r)
	if !ok || release == nil {
		t.Fatal("no reservation")
	}
	f.request("PUT", path+"/file?path=body", "reserve-001", "private content", 429)
	release()
	f.request("PUT", path+"/file?path=body", "reserve-002", "private content", 200)
	if f.transferBytes != 0 || f.transfers != 0 {
		t.Fatal("leaked transfer budget")
	}
	f.guard.memory = func() (uint64, error) { return 1024, nil }
	f.post("jobs", "ram-low1", `{"command":["build"]}`, 429)
	if e.runs.Load() != 0 {
		t.Fatal("ran without headroom")
	}
	f.guard.memory = func() (uint64, error) { return 8192, nil }
	e.blocked.Store(true)
	j := f.post("jobs", "scratch1", `{"command":["build"]}`, 202)
	f.wait(field(j, "id"), "recovery")
	if len(f.db.Placements) != 2 {
		t.Fatal("released disputed quota")
	}
	f.post("jobs", "blocked1", `{"command":["build"]}`, 429)
	usage := f.get("usage", 200)
	if !strings.Contains(usage, `"cleanupPending":1`) || !strings.Contains(usage, `"operator":`) {
		t.Fatal("missing diagnostics")
	}
	for _, secret := range []string{v, f.token, f.cfg.DataDir, field(j, "id"), "private content", "reserve-002", "vault:"} {
		if strings.Contains(usage, secret) {
			t.Error("diagnostic contains sensitive field")
		}
	}
	e.blocked.Store(false)
	f.sweep()
	if len(f.db.Placements) != 1 {
		t.Fatal("did not reclaim confirmed scratch")
	}
	slot := f.guard.slot(f.db.Placements[v])
	d := disks[slot]
	d.bytes++
	disks[slot] = d
	f.request("PUT", path+"/file?path=body", "quota-fault", "altered", 503)
	if field(f.get(path, 200), "state") != "recovery" {
		t.Fatal("lost quota did not fence volume")
	}
	f.post("volumes", "create-002", `{"name":"safe"}`, 201)
}

func TestRetentionBuckets(t *testing.T) {
	s := &Server{guard: &protection{}, cfg: Config{Retain: 1}}
	at := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	var copies []*Snapshot
	for _, ago := range []time.Duration{0, 10 * time.Minute, 20 * time.Minute, 40 * time.Minute, 2 * time.Hour, 25 * time.Hour, 26 * time.Hour, 8 * 24 * time.Hour} {
		copies = append(copies, &Snapshot{CreatedAt: at.Add(-ago)})
	}
	got := s.expired(copies, at)
	if len(got) != 4 || got[0] != copies[2] || got[1] != copies[3] || got[2] != copies[6] || got[3] != copies[7] {
		t.Fatalf("unexpected expiration: %v", got)
	}
}

func TestPressureKeepsRecoveryAndDeduplicatesAlerts(t *testing.T) {
	f, disks, _ := guarded(t)
	v := f.volume()
	path := "volumes/" + v
	f.request("PUT", path+"/file?path=body", "initial1", "sensitive draft", 200)
	snap := field(f.post(path+"/snapshots", "snapshot-01", "{}", 201), "id")
	original := disks[f.cfg.BackupDir]
	low := original
	low.available = reserveBytes - 1
	disks[f.cfg.BackupDir] = low
	f.sweep()
	n := len(f.db.Receipts)
	revision := f.db.Revision
	f.sweep()
	if f.db.Revision != revision || len(f.db.Receipts) != n {
		t.Fatal("repeated alarm churn")
	}
	r := httptest.NewRequest("PUT", "/v1/"+path+"/file?path=body", strings.NewReader("later"))
	r.Header.Set("Authorization", "Bearer "+f.token)
	r.Header.Set("Idempotency-Key", "block-new")
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != 503 || !strings.Contains(w.Body.String(), "backup_fence") {
		t.Fatal("issued a write on a full destination")
	}
	f.post(path+"/snapshots", "manual-01", "{}", 429)
	copy := field(f.post("snapshots/"+snap+"/restore", "restore-1", `{"name":"check"}`, 201), "id")
	if f.get("volumes/"+copy+"/file?path=body", 200) != "sensitive draft" {
		t.Fatal("full backup store prevented a safe restore")
	}
	summary, err := Diagnostics(f.cfg.DataDir)
	if err != nil || summary.BackupErrors == 0 {
		t.Fatal("missing diagnostic")
	}
	for _, value := range []string{"sensitive", f.token, v, snap, "initial1", f.cfg.DataDir} {
		if strings.Contains(string(encode(summary)), value) {
			t.Error("sensitive diagnostic output")
		}
	}
	disks[f.cfg.BackupDir] = original
	f.sweep()
	f.request("PUT", path+"/file?path=body", "healthy1", "new", 200)
	state := disks[f.cfg.DataDir]
	state.free = 1
	disks[f.cfg.DataDir] = state
	r = httptest.NewRequest("POST", "/v1/jobs", strings.NewReader(`{"command":["build"]}`))
	r.Header.Set("Authorization", "Bearer "+f.token)
	r.Header.Set("Idempotency-Key", "no-inode")
	w = httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatal("missing backpressure")
	}
	f.get("operations/by-key/no-inode", 404)
	f.get(path+"/files", 200)
}

func TestProductionRefusesUnprovisionedAndDowngrade(t *testing.T) {
	cfg := config(t)
	cfg.Production = true
	if err := Preflight(cfg); err == nil {
		t.Fatal("preflight accepted ordinary storage")
	}
	if _, err := Open(cfg, new(testEngine)); err == nil {
		t.Fatal("accepted ordinary storage")
	}
	if _, err := os.Stat(cfg.DataDir); !os.IsNotExist(err) {
		t.Fatal("preflight created state")
	}
	cfg.Production = false
	f := setup(t, cfg, new(testEngine))
	f.mu.Lock()
	f.db.Schema = 2
	f.db.BackupID = random(32)
	f.db.BackupSource = "vault:/sandbox"
	f.db.Placements = map[string]int{}
	err := f.save()
	f.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if s, err := Open(cfg, new(testEngine)); err == nil {
		s.Close()
		t.Fatal("implicitly opened production layout")
	}
}

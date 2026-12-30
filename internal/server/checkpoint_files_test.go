// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

// Hold the second workspace lookup after pinning the first. Both are real
// on-disk volumes. Only the guard's mount and capacity observations are fake.
func checkpointPair(t *testing.T, timeout time.Duration) (*fixture, string, string, func() *contractCheckpoint, func()) {
	t.Helper()
	f, disks, _ := guarded(t)
	spool := filepath.Join(f.cfg.DataDir, "spool")
	d := disks[spool]
	d.blockSize = 4096
	disks[spool] = d
	ids := []string{f.volume(), field(f.post("volumes", "create-002", `{"name":"second"}`, 201), "id")}
	slices.Sort(ids)
	slot := f.guard.slot(f.db.Placements[ids[1]])
	entered, release := make(chan struct{}), make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	start := func() *contractCheckpoint {
		t.Helper()
		inspect := f.guard.inspect
		var held atomic.Bool
		f.guard.inspect = func(path string) (disk, error) {
			if path == slot && held.CompareAndSwap(false, true) {
				close(entered)
				select {
				case <-release:
				case <-time.After(timeout):
					return disk{}, context.DeadlineExceeded
				}
			}
			return inspect(path)
		}
		call := startTimedCheckpoint(t, f.Server, contractGeneration, timeout+5*time.Second)
		t.Cleanup(resume)
		select {
		case <-entered:
		case <-call.done:
			t.Fatalf("checkpoint returned before second workspace: %v", call.err)
		case <-time.After(5 * time.Second):
			t.Fatal("no workspace lookup")
		}
		return call
	}
	return f, ids[0], ids[1], start, resume
}

func TestLiveCheckpointFilesAndReceipts(t *testing.T) {
	// The release signal holds the cut while 64 receipts are persisted.
	// Leave headroom for the race detector on contended storage. Keep the
	// watchdog below the independent 90-second backup freshness limit.
	f, first, second, start, resume := checkpointPair(t, time.Minute)
	path := first + "/file-revision?path=folder%2Fnotes"
	before := f.revision(path, "original-edit", "original", "*", 200)
	tag := before.Header().Get("ETag")
	cred := f.post("credentials", "limited-device", fmt.Sprintf(`{"name":"tablet","ttlSeconds":600,"volumeId":%q}`, second), 201)
	device := *f
	device.token = field(cred, "token")
	// Force a real indexed receipt to cold storage and fill the hot tier.
	f.mu.Lock()
	for len(f.db.Receipts) <= hotReceiptLimit {
		k := id("op")
		f.db.Receipts[k] = &receipt{Operation: Operation{ID: k, State: "succeeded", CreatedAt: now()}}
	}
	err := f.archive()
	for len(f.db.Receipts) < hotReceiptLimit {
		k := id("op")
		f.db.Receipts[k] = &receipt{Operation: Operation{ID: k, State: "succeeded", CreatedAt: now()}}
	}
	if err == nil {
		err = f.save()
	}
	rev := f.db.Revision
	f.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	call := start()
	if paused, phase := f.contractCheckpointStatus(); !paused || phase != copying {
		t.Fatal("expected paused job admission")
	}
	f.expectCheckpointBusy("jobs", "job-before-release", contractHold)
	f.expectCheckpointBusy("volumes/"+first+"/snapshots", "manual-before-release", "{}")
	f.revision(second+"/file?path=notes", "not-pinned", "other", "", 429)
	f.get("operations/by-key/not-pinned", 404)
	device.revision(path, "wrong-volume", "modified", tag, 429)
	firstEdit := f.revision(path, "after-cut", "changed", tag, 200)
	op := firstEdit.Header().Get("X-Operation-Id")
	if op == "" || tag == firstEdit.Header().Get("ETag") {
		t.Fatal("missing new receipt or revision")
	}
	f.revision(path, "conflicting-change", "conflict", tag, 412)
	f.revision(path, "after-cut", "different", tag, 409)
	f.revision(first+"/file?path=new%2Ffile", "new-upload", "added", "", 200)
	f.revision(first+"/file?path=folder%2Fnotes", "another-upload", "third", "", 200)
	if f.revision(path, "", "", "", 200).Body.String() != "third" {
		t.Fatal("lost live save")
	}
	for i := 4; i < checkpointFileLimit; i++ {
		f.revision(path, fmt.Sprintf("stale-revision-%02d", i), "stale", tag, 412)
	}
	blocked := f.revision(first+"/file?path=next", "try-after-copy", "later", "", 429)
	if blocked.Header().Get("X-Operation-Id") != "" || blocked.Header().Get("Retry-After") == "" || !strings.Contains(blocked.Body.String(), "checkpoint_busy") {
		t.Fatal("budget must reject without a receipt")
	}
	f.get("operations/by-key/try-after-copy", 404)
	replay := f.revision(path, "after-cut", "changed", tag, 200)
	if op != replay.Header().Get("X-Operation-Id") || replay.Header().Get("ETag") != firstEdit.Header().Get("ETag") {
		t.Fatal("replay lost identity")
	}
	f.post("credentials/"+field(cred, "id")+"/revoke", "late-revocation", "{}", 200)
	device.get("volumes", 401)
	if paused, phase := f.contractCheckpointStatus(); !paused || phase != copying {
		t.Fatal("checkpoint left the copy phase before the final receipt")
	}
	resume()
	report, err := call.wait(t, 10*time.Second)
	if err != nil || report.Revision != rev || report.ColdReceipts != 64 {
		t.Fatalf("checkpoint metadata changed: %+v %v", report, err)
	}
	f.revision(first+"/file?path=next", "try-after-copy", "later", "", 200)
	f.get("operations/"+op, 200)
	next := config(t)
	next.KeyFile = f.cfg.KeyFile
	if _, err := RestoreCheckpoint(t.Context(), next, filepath.Join(f.cfg.BackupDir, contractGeneration), report.CatalogSHA256, ""); err != nil {
		t.Fatal(err)
	}
	g := setup(t, next, new(testEngine))
	if g.revision(path, "", "", "", 200).Body.String() != "original" {
		t.Fatal("restored post-point bytes")
	}
	g.get("volumes/"+first+"/file?path=new%2Ffile", 404)
	g.get("operations/by-key/original-edit", 200)
	g.get("operations/"+op, 404)
	for _, key := range []string{"after-cut", "conflicting-change", "new-upload", "another-upload", "late-revocation", "try-after-copy"} {
		g.get("operations/by-key/"+key, 404)
	}
}

func TestLiveCheckpointFileProtection(t *testing.T) {
	for _, scenario := range []string{"expired", "lost-key", "canceled", "pressure", "dirty"} {
		t.Run(scenario, func(t *testing.T) {
			f, v, _, start, resume := checkpointPair(t, 15*time.Second)
			call := start()
			path := v + "/file?path=sample"
			want := 429
			switch scenario {
			case "expired":
				stale := *f.guard.target.Load()
				stale.checked = now().Add(-91 * time.Second)
				f.guard.target.Store(&stale)
			case "lost-key":
				if err := os.Rename(f.cfg.KeyFile, f.cfg.KeyFile+".offline"); err != nil {
					t.Fatal(err)
				}
			case "canceled":
				call.cancel()
			case "pressure":
				small := *f.guard.target.Load()
				small.available = reserveBytes + f.guard.archiveSize() - 1
				f.guard.target.Store(&small)
			case "dirty":
				f.mu.Lock()
				old := now().Add(-writeWindow)
				f.db.Volumes[v].DirtySince = &old
				f.mu.Unlock()
				want = 503
			}
			w := f.revision(path, "fenced-edit", "late", "", want)
			if want == 429 && (w.Header().Get("X-Operation-Id") != "" || !strings.Contains(w.Body.String(), "checkpoint_busy")) {
				t.Fatal("consumed blocked intent")
			}
			if want == 503 && !strings.Contains(w.Body.String(), "backup_fence") {
				t.Fatal("dirty window bypassed")
			}
			f.get("volumes/"+path, 404)
			resume()
			report, err := call.wait(t, 5*time.Second)
			if scenario == "lost-key" || scenario == "canceled" {
				if err == nil || report.CatalogSHA256 != "" || f.backupOnline() {
					t.Fatal("unconfirmed checkpoint retained approval")
				}
			} else if err != nil || !f.backupWritable() {
				t.Fatalf("fresh sample missing: %v", err)
			}
			if scenario == "expired" || scenario == "pressure" {
				f.revision(path, "fenced-edit", "late", "", 200)
			}
		})
	}
}

func TestLiveCheckpointCloseWaitsForFile(t *testing.T) {
	f, v, _, start, resume := checkpointPair(t, 15*time.Second)
	call := start()
	entered, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	root := f.store.WorkspaceRoot
	var held atomic.Bool
	f.store.WorkspaceRoot = func(id string) (string, error) {
		if held.CompareAndSwap(false, true) {
			close(entered)
			<-release
		}
		return root(id)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := httptest.NewRequest("PUT", "/v1/volumes/"+v+"/file?path=last", strings.NewReader("committed"))
		r.Header.Set("Authorization", "Bearer "+f.token)
		r.Header.Set("Idempotency-Key", "final-intent")
		w := httptest.NewRecorder()
		f.h.ServeHTTP(w, r)
		done <- w
	}()
	select {
	case <-entered:
	case w := <-done:
		t.Fatalf("write returned early: %d", w.Code)
	case <-time.After(3 * time.Second):
		t.Fatal("no admitted write")
	}
	closed := make(chan error, 1)
	go func() { closed <- f.Close() }()
	<-f.ctx.Done()
	resume()
	if _, err := call.wait(t, 5*time.Second); !errors.Is(err, context.Canceled) {
		t.Fatalf("copy not canceled: %v", err)
	}
	select {
	case <-closed:
		t.Fatal("unlocked with a running receipt")
	case <-time.After(50 * time.Millisecond):
	}
	if lock, err := lockOffline(f.cfg.DataDir, false); err == nil {
		lock.Close()
		t.Fatal("successor acquired lock before commit")
	}
	unblock()
	var op string
	select {
	case w := <-done:
		if w.Code != 200 {
			t.Fatalf("write returned %d", w.Code)
		}
		op = w.Header().Get("X-Operation-Id")
	case <-time.After(3 * time.Second):
		t.Fatal("admitted write blocked")
	}
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("shutdown blocked")
	}
	db, err := readDrained(f.cfg.DataDir)
	if err != nil || db.Receipts[op] == nil || db.Receipts[op].State != "succeeded" {
		t.Fatal("receipt not durable on shutdown")
	}
}

func TestCheckpointLargeWorkspaceWaitsForReadback(t *testing.T) {
	f := setup(t, checkpointContractConfig(t), new(testEngine))
	v := f.volume()
	for i := range maxPinnedEntries + 1 {
		if err := os.WriteFile(filepath.Join(f.store.Path(v), fmt.Sprint(i)), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	f.mu.Lock()
	f.checkpoint.phase, f.checkpoint.done = draining, make(chan struct{})
	f.mu.Unlock()
	defer func() { f.mu.Lock(); close(f.checkpoint.done); f.checkpoint = checkpointState{}; f.mu.Unlock() }()
	db, _, err := f.waitForWriters(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	dest := volume.Store{Root: f.store.Root, BackupRoot: t.TempDir(), Key: f.store.Key, CheckBackup: func(*os.Root) error {
		calls++
		w := f.revision(v+"/file?path=0", "deferred-edit", "new", "", 0)
		if w.Code != 429 || w.Header().Get("X-Operation-Id") != "" {
			return errors.New("allocated receipt during fallback")
		}
		return nil
	}}
	m := inventory{Workspaces: map[string]string{}, Objects: map[string]string{}}
	if err := m.captureWorkspaces(t.Context(), db.Volumes, dest, f.Server); err != nil || calls < 2 {
		t.Fatalf("incomplete fallback: %d %v", calls, err)
	}
	f.revision(v+"/file?path=0", "deferred-edit", "new", "", 200)
	name := m.Workspaces[v]
	dest.CheckBackup = nil
	restored := id("vol")
	if err := dest.RestoreVerified(t.Context(), name, restored, m.Objects[name]); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(dest.Path(restored), "0")); err != nil || len(b) != 0 {
		t.Fatal("large workspace included late write")
	}
}

// Opt in to a real-time delay longer than the previous slow copy. This checks
// service admission and the 90 s freshness fence, not NFS speed or host loss.
func TestLiveCheckpointDelayedFileCadence(t *testing.T) {
	if os.Getenv("SANDBOX_CHECKPOINT_DELAY_TEST") != "1" {
		t.Skip("opt in to the 105-second checkpoint stall")
	}
	f, v, _, start, resume := checkpointPair(t, 130*time.Second)
	path := v + "/file?path=sample"
	started := time.Now()
	var last time.Time
	var longest time.Duration
	var successful []string
	refused := 0
	probe := func(n int) {
		t.Helper()
		key := fmt.Sprintf("probe-%03d", n)
		w := f.revision(path, key, key, "", 0)
		if w.Code == 429 && strings.Contains(w.Body.String(), "checkpoint_busy") && w.Header().Get("X-Operation-Id") == "" {
			f.get("operations/by-key/"+key, 404)
			refused++
			t.Logf("elapsed_ms=%d attempt=%d checkpoint_busy", time.Since(started).Milliseconds(), n)
			return
		}
		at := time.Now()
		if w.Code != 200 || w.Header().Get("X-Operation-Id") == "" || f.get("volumes/"+path, 200) != key {
			t.Fatalf("unconfirmed write %d, status %d", n, w.Code)
		}
		if !last.IsZero() {
			longest = max(longest, at.Sub(last))
		}
		last = at
		successful = append(successful, key)
		t.Logf("elapsed_ms=%d attempt=%d confirmed_and_read", at.Sub(started).Milliseconds(), n)
	}
	probe(0)
	call := start()
	for n := 1; n <= 7; n++ {
		select {
		case <-time.After(15 * time.Second):
			probe(n)
		case <-call.done:
			t.Fatalf("stall ended early: %v", call.err)
		}
	}
	resume()
	report, err := call.wait(t, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	probe(8)
	if len(successful) < 7 || refused < 1 || longest > time.Minute || successful[len(successful)-1] != "probe-008" {
		t.Fatalf("confirmed=%d refused=%d max_gap=%v", len(successful), refused, longest)
	}
	next := config(t)
	next.KeyFile = f.cfg.KeyFile
	if _, err := RestoreCheckpoint(t.Context(), next, filepath.Join(f.cfg.BackupDir, contractGeneration), report.CatalogSHA256, ""); err != nil {
		t.Fatal(err)
	}
	g := setup(t, next, new(testEngine))
	if g.get("volumes/"+path, 200) != "probe-000" {
		t.Fatal("restored later write")
	}
	g.get("operations/by-key/probe-000", 200)
	for _, key := range successful[1:] {
		g.get("operations/by-key/"+key, 404)
	}
	t.Logf("copy_ms=%d confirmed=%d refused=%d max_gap_ms=%d recovered_original=true", report.ElapsedMS, len(successful), refused, longest.Milliseconds())
}

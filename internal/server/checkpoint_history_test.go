// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHistoryRoundTrip(t *testing.T) {
	from := t.TempDir()
	for _, kind := range historyDirs {
		if err := os.Mkdir(filepath.Join(from, kind), 0700); err != nil {
			t.Fatal(err)
		}
	}
	keyed := receipt{Operation: Operation{ID: id("op"), State: "succeeded"}, KeyHash: hash([]byte("key"))}
	auto := receipt{Operation: Operation{ID: id("op"), State: "interrupted"}}
	job := Job{ID: id("job"), OperationID: keyed.ID, State: "timed_out", Cleanup: true, Stdout: strings.Repeat("x", 90_000)}
	keyed.Action, keyed.ResourceID, keyed.Status, keyed.State = "job.start", job.ID, 202, "failed"
	db := state{Jobs: map[string]*Job{job.ID: &job}}
	db.Usage.Completed = 1
	// Noncanonical spacing and output larger than the stream buffer must survive.
	original := append(encode(keyed), '\n')
	records := map[string][]byte{
		"receipts/" + keyed.ID:          original,
		"receipts/key-" + keyed.KeyHash: original,
		"receipts/" + auto.ID:           encode(auto),
		"results/" + job.ID:             encode(job),
	}
	for name, b := range records {
		if err := os.WriteFile(filepath.Join(from, name), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if packed, err := needsPackedHistory(t.Context(), from); err != nil || packed {
		t.Fatalf("unexpected format: %v, %v", packed, err)
	}
	stage := t.TempDir()
	counts, err := packHistory(t.Context(), from, stage, db)
	var total int64
	for _, v := range records {
		total += int64(len(v))
	}
	if err != nil || counts != (historyCounts{Receipts: 2, Keys: 1, Results: 1, ExpandedBytes: total}) {
		t.Fatalf("pack: %v, %v", counts, err)
	}
	measured, stream, err := measureHistory(t.Context(), from)
	if err != nil || measured != counts || stream != total-int64(len(original))+3*4 {
		t.Fatalf("staging estimate: %+v, %d, %v", measured, stream, err)
	}
	if info, err := os.Stat(filepath.Join(stage, historyFile)); err != nil || info.Size() != stream {
		t.Fatalf("packed size differs from estimate: %v", err)
	}
	if _, err := packHistory(t.Context(), from, stage, db); !errors.Is(err, os.ErrExist) {
		t.Fatal("overwrote history")
	}
	for _, mode := range []struct {
		source string
		packed *historyCounts
	}{{from, nil}, {stage, &counts}} {
		var r RecoveryReport
		dst := t.TempDir()
		if err := materializeHistory(t.Context(), mode.source, dst, db, mode.packed, true, &r); err != nil {
			t.Fatal(err)
		}
		if r.ColdReceipts != 2 || r.Results != 1 {
			t.Fatalf("counts: %+v", r)
		}
		for name, want := range records {
			if got, err := readRecordFile(filepath.Join(dst, name)); err != nil || !bytes.Equal(got, want) {
				t.Fatalf("changed %s: %v", name, err)
			}
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := packHistory(ctx, from, t.TempDir(), db); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored pack cancellation")
	}
	if err := materializeHistory(ctx, stage, t.TempDir(), db, &counts, true, new(RecoveryReport)); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored restore cancellation")
	}
	db.Jobs = map[string]*Job{id("job"): &job}
	if err := materializeHistory(t.Context(), stage, t.TempDir(), db, &counts, true, new(RecoveryReport)); err == nil {
		t.Fatal("missing indexed job")
	}
	if _, err := packHistory(t.Context(), from, t.TempDir(), db); err == nil {
		t.Fatal("packed missing indexed job")
	}
	db.Jobs = nil
	key := filepath.Join(from, "receipts", "key-"+keyed.KeyHash)
	reject := func() {
		t.Helper()
		if _, err := packHistory(t.Context(), from, t.TempDir(), db); err == nil {
			t.Fatal("accepted invalid index")
		}
	}
	if err := os.Remove(key); err != nil {
		t.Fatal(err)
	}
	reject()
	if err := os.WriteFile(key, encode(keyed), 0600); err != nil {
		t.Fatal(err)
	}
	reject()
	if err := os.Remove(filepath.Join(from, "receipts", keyed.ID)); err != nil {
		t.Fatal(err)
	}
	reject()
}

func TestHistoryRequiresJobAdmission(t *testing.T) {
	src := t.TempDir()
	for _, kind := range historyDirs {
		if err := os.Mkdir(filepath.Join(src, kind), 0700); err != nil {
			t.Fatal(err)
		}
	}
	j := Job{ID: id("job"), OperationID: id("op"), State: "succeeded", Cleanup: true}
	if err := os.WriteFile(filepath.Join(src, "results", j.ID), encode(j), 0600); err != nil {
		t.Fatal(err)
	}
	op := &receipt{Operation: Operation{ID: j.OperationID, ResourceID: j.ID, Action: "job.start", State: "succeeded"}, Status: 202, KeyHash: strings.Repeat("1", 64)}
	db := state{Receipts: map[string]*receipt{op.ID: op}}
	db.Usage.Completed = 1
	stage := t.TempDir()
	counts, err := packHistory(t.Context(), src, stage, db)
	if err != nil {
		t.Fatal(err)
	}
	delete(db.Receipts, op.ID)
	if _, err := packHistory(t.Context(), src, t.TempDir(), db); !errors.Is(err, errGeneration) {
		t.Fatalf("missing receipt at pack: %v", err)
	}
	if err := materializeHistory(t.Context(), stage, t.TempDir(), db, &counts, true, new(RecoveryReport)); !errors.Is(err, errGeneration) {
		t.Fatalf("missing receipt at restore: %v", err)
	}
}

func TestInvalidPackedHistory(t *testing.T) {
	r := receipt{Operation: Operation{ID: id("op"), State: "failed"}, KeyHash: hash([]byte("shared"))}
	other := r
	other.ID = id("op")
	frame := func(b []byte) []byte { return append(binary.BigEndian.AppendUint32(nil, uint32(len(b))), b...) }
	one := frame(encode(r))
	two := historyCounts{Receipts: 2, Keys: 2, ExpandedBytes: 4 * int64(len(one)-4)}
	single := historyCounts{Receipts: 1, Keys: 1, ExpandedBytes: 2 * int64(len(one)-4)}
	waiting := r
	waiting.State = "running"
	missing := r
	missing.State = ""
	invalid := r
	invalid.ID = "../file"
	badKey := r
	badKey.KeyHash = "not-a-digest"
	result := Job{ID: id("job"), OperationID: id("op"), Cleanup: true, State: "succeeded"}
	resultFrame := frame(encode(result))
	result.State = "recovery"
	for _, tc := range []struct {
		name   string
		body   []byte
		counts historyCounts
	}{
		{"short-length", one[:3], single},
		{"zero", make([]byte, 4), single},
		{"too-long", binary.BigEndian.AppendUint32(nil, maxHistoryRecord+1), single},
		{"truncated", one[:len(one)-1], single},
		{"extra", append(bytes.Clone(one), 0), single},
		{"duplicate-id", append(bytes.Clone(one), one...), two},
		{"duplicate-key", append(bytes.Clone(one), frame(encode(other))...), two},
		{"bad-bytes", one, historyCounts{Receipts: 1, Keys: 1, ExpandedBytes: single.ExpandedBytes + 1}},
		{"missing-key-count", one, historyCounts{Receipts: 1, ExpandedBytes: single.ExpandedBytes}},
		{"invalid-key-count", one, historyCounts{Receipts: 1, Keys: 2}},
		{"invalid-state", frame(encode(waiting)), single},
		{"missing-state", frame(encode(missing)), single},
		{"invalid-id", frame(encode(invalid)), single},
		{"invalid-key", frame(encode(badKey)), single},
		{"invalid-result", frame(encode(result)), historyCounts{Results: 1, ExpandedBytes: int64(len(encode(result)))}},
		{"duplicate-result", append(bytes.Clone(resultFrame), resultFrame...), historyCounts{Results: 2, ExpandedBytes: 2 * int64(len(resultFrame)-4)}},
		{"wrong-kind", resultFrame, single},
		{"wrong-count", one, two},
		{"malformed", frame([]byte("{")), single},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src, dst := t.TempDir(), t.TempDir()
			if err := os.WriteFile(filepath.Join(src, historyFile), tc.body, 0600); err != nil {
				t.Fatal(err)
			}
			var db state
			db.Usage.Completed = int64(tc.counts.Results)
			db.Receipts = map[string]*receipt{result.OperationID: {Operation: Operation{ID: result.OperationID, ResourceID: result.ID, Action: "job.start", State: "succeeded"}, Status: 202, KeyHash: strings.Repeat("1", 64)}}
			if err := materializeHistory(t.Context(), src, dst, db, &tc.counts, true, new(RecoveryReport)); err == nil {
				t.Fatal("accepted invalid history")
			}
		})
	}
	linked := t.TempDir()
	if err := os.WriteFile(filepath.Join(linked, "target"), one, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target", filepath.Join(linked, historyFile)); err != nil {
		t.Fatal(err)
	}
	if err := materializeHistory(t.Context(), linked, t.TempDir(), state{}, &single, true, new(RecoveryReport)); err == nil {
		t.Fatal("followed a link")
	}
}

func TestCatalogVersion(t *testing.T) {
	ok := &historyCounts{Receipts: 1, Keys: 1, ExpandedBytes: 100}
	for _, tc := range []struct {
		version int
		counts  *historyCounts
		valid   bool
	}{
		{0, nil, false}, {1, nil, true}, {1, ok, false}, {2, nil, false}, {2, &historyCounts{}, false}, {2, ok, true}, {3, ok, false},
		{2, &historyCounts{Receipts: -1}, false}, {2, &historyCounts{Keys: -1}, false}, {2, &historyCounts{Results: 1}, false},
	} {
		m := inventory{Version: tc.version, PackedHistory: tc.counts, TakenAt: now(), BinarySHA256: hash(nil)}
		if err := m.validate(state{}); (err == nil) != tc.valid {
			t.Errorf("v%d %+v: %v", tc.version, tc.counts, err)
		}
	}
}

// The encrypted staging catalog already consumes space at this point. Reserve
// space for both expanded receipt indexes before writing the first file.
func TestHistorySpace(t *testing.T) {
	h := historyCounts{Receipts: 50001, Keys: 50001, Results: 1, ExpandedBytes: 61502004}
	d := disk{free: reserveInodes + 100003 + 2, available: reserveBytes + 61502004 + 100003*4096, blockSize: 4096}
	guard := protection{inspect: func(string) (disk, error) { return d, nil }}
	if err := guard.checkHistorySpace("", &h); err != nil {
		t.Fatal(err)
	}
	d.free--
	if err := guard.checkHistorySpace("", &h); !errors.Is(err, errCapacity) {
		t.Fatal("ignored inode pressure")
	}
	d.free++
	d.available--
	if err := guard.checkHistorySpace("", &h); !errors.Is(err, errCapacity) {
		t.Fatal("ignored block rounding")
	}
	src := t.TempDir()
	for _, kind := range historyDirs {
		if err := os.Mkdir(filepath.Join(src, kind), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(src, "receipts", id("op")), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	d.free = reserveInodes + 2
	if err := guard.checkHistorySpace(src, nil); !errors.Is(err, errCapacity) {
		t.Fatal("ignored loose receipts")
	}
	d.free++
	if err := guard.checkHistorySpace(src, nil); err != nil {
		t.Fatal(err)
	}
}

func TestCheckpointStageBudget(t *testing.T) {
	// Exercise the format boundary without creating a hundred thousand files.
	h := historyCounts{Receipts: looseHistoryLimit / 2, Keys: looseHistoryLimit / 2, ExpandedBytes: looseHistoryLimit * 100}
	loose := historyStage(h, int64(h.Receipts)*104)
	if loose.packed || loose.bytes != looseHistoryLimit*100 || loose.files != looseHistoryLimit+2 || loose.dirs != 5 {
		t.Fatalf("loose budget: %+v", loose)
	}
	h.Results++
	h.ExpandedBytes += 201
	packed := historyStage(h, int64(h.Receipts)*104+205)
	if !packed.packed || packed.bytes != uint64(h.Receipts)*104+205 || packed.files != 3 || packed.dirs != 3 {
		t.Fatalf("packed budget: %+v", packed)
	}
	for _, st := range []checkpointStage{loose, packed} {
		d := disk{free: reserveInodes + st.files + st.dirs, available: reserveBytes + st.bytes + 4096*st.files, blockSize: 4096}
		p := protection{inspect: func(string) (disk, error) { return d, nil }}
		if err := st.check(&p); err != nil {
			t.Fatal(err)
		}
		d.free--
		if !errors.Is(st.check(&p), errCapacity) {
			t.Fatalf("ignored missing inode: %+v", st)
		}
		d.free++
		d.available--
		if !errors.Is(st.check(&p), errCapacity) {
			t.Fatalf("ignored missing byte: %+v", st)
		}
		d.available++
		d.blockSize = 0
		if !errors.Is(st.check(&p), errCapacity) {
			t.Fatal("accepted unknown block size")
		}
		d.blockSize = 4096
		p.inspect = func(string) (disk, error) { return d, errDisk }
		if !errors.Is(st.check(&p), errCapacity) {
			t.Fatal("accepted unavailable capacity")
		}
	}
}

func TestCheckpointStageRefusalPreservesHistory(t *testing.T) {
	f, disks, _ := guarded(t)
	spool := filepath.Join(f.cfg.DataDir, "spool")
	d := disks[spool]
	d.blockSize = 4096
	disks[spool] = d
	r := receipt{Operation: Operation{ID: id("op"), State: "succeeded"}, KeyHash: hash([]byte("index"))}
	records := map[string][]byte{r.ID: encode(r), "key-" + r.KeyHash: encode(r), ".commit-123": []byte("partial")}
	for name, body := range records {
		if err := os.WriteFile(filepath.Join(f.cfg.DataDir, "receipts", name), body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	previous, err := f.LiveCheckpoint(t.Context(), contractGeneration)
	if err != nil || previous.ColdReceipts != 1 {
		t.Fatalf("first generation: %v", err)
	}
	name := "checkpoint-" + random(16)
	// Two receipt files plus two metadata files and five directories.
	d.free = reserveInodes + 9
	for _, pressure := range []disk{
		{blockSize: 4096, available: d.available, free: d.free - 1},
		{blockSize: 4096, available: reserveBytes + 4*4096, free: d.free},
	} {
		disks[spool] = pressure
		report, err := f.LiveCheckpoint(t.Context(), name)
		if !errors.Is(err, errCapacity) || CheckpointFailure(err) != "capacity" || report.CatalogSHA256 != "" {
			t.Fatalf("expected capacity refusal: %v", err)
		}
		if _, err := os.Lstat(filepath.Join(f.cfg.BackupDir, name)); !os.IsNotExist(err) {
			t.Fatal("created a generation before checking the spool")
		}
	}
	if !f.checkpoint.verifiedPoint.Equal(previous.Point) || f.checkpoint.done != nil {
		t.Fatal("lost previous recovery point or left admission paused")
	}
	for name, body := range records {
		if got, err := os.ReadFile(filepath.Join(f.cfg.DataDir, "receipts", name)); err != nil || !bytes.Equal(got, body) {
			t.Fatalf("changed source %s: %v", name, err)
		}
	}
	if b, err := os.ReadFile(filepath.Join(f.cfg.BackupDir, contractGeneration, catalog)); err != nil || hash(b) != previous.CatalogSHA256 {
		t.Fatal("changed prior catalog")
	}
	disks[spool] = d
	if _, err := f.LiveCheckpoint(t.Context(), name); err != nil {
		t.Fatalf("retry at exact inode budget: %v", err)
	}
}

func TestCheckpointSharesSpoolWithActiveTransfers(t *testing.T) {
	f, disks, _ := guarded(t)
	path := filepath.Join(f.cfg.DataDir, "spool")
	d := disks[path]
	d.blockSize = 4096
	stage := checkpointStage{bytes: 1 << 20, files: 3, dirs: 3}
	d.available = reserveBytes + f.guard.archiveSize() + stage.bytes
	disks[path] = d
	req := httptest.NewRequest("GET", "/v1/volumes/example/export", nil)
	req.Header.Set("Authorization", "Bearer "+f.token)
	release, ok := f.reserveTransfer(req)
	if !ok {
		t.Fatal("expected transfer before checkpoint")
	}
	if err := f.holdStage(&stage); !errors.Is(err, errCapacity) {
		t.Fatalf("ignored outstanding transfer: %v", err)
	}
	release()
	if err := f.holdStage(&stage); err != nil {
		t.Fatal(err)
	}
	if _, ok := f.reserveTransfer(req); ok {
		t.Fatal("oversubscribed catalog reservation")
	}
	d.available += 4 * d.blockSize
	disks[path] = d
	release, ok = f.reserveTransfer(req)
	if !ok {
		t.Fatal("incorrectly blocked concurrent transfer")
	}
	if err := f.checkStage(); err != nil {
		t.Fatal(err)
	}
	release()
	f.releaseStage()
	d.available = reserveBytes + f.guard.archiveSize()
	disks[path] = d
	release, ok = f.reserveTransfer(req)
	if !ok {
		t.Fatal("catalog reservation leaked")
	}
	release()
}

func TestCheckpointStageRechecksSpool(t *testing.T) {
	f, disks, _ := guarded(t)
	db, err := readDrained(f.cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	p := policy(f.cfg, nil)
	samples := 0
	p.inspect = func(path string) (disk, error) {
		d := disks[path]
		if path == filepath.Join(f.cfg.DataDir, "spool") {
			samples++
			d.blockSize = 4096
			if samples == 2 {
				return disk{}, errDisk
			}
		}
		return d, nil
	}
	out := filepath.Join(f.cfg.BackupDir, contractGeneration)
	report, err := writeGeneration(t.Context(), f.cfg, out, db, now(), now(), &Server{guard: p})
	if !errors.Is(err, errCapacity) || samples != 2 || report.CatalogSHA256 != "" {
		t.Fatalf("lost spool accounting during copy: %d samples, %v", samples, err)
	}
	if entries, err := os.ReadDir(out); err != nil || len(entries) != 0 {
		t.Fatalf("expected an unpublished generation: %v", err)
	}
}

func TestCheckpointAfterInterruptedStaging(t *testing.T) {
	cfg := config(t)
	f := setup(t, cfg, new(testEngine))
	f.volume()
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	abandoned := filepath.Join(cfg.DataDir, "receipts", ".commit-123456")
	if err := os.WriteFile(abandoned, []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	summary, err := Diagnostics(cfg.DataDir)
	if err != nil || summary.StagedHistory != 1 || summary.ColdReceipts != 0 {
		t.Fatalf("staged history: %+v %v", summary, err)
	}
	report, err := Checkpoint(t.Context(), cfg, filepath.Join(t.TempDir(), "generation"))
	if err != nil || report.ColdReceipts != 0 {
		t.Fatalf("abandoned staging blocked checkpoint: %v", err)
	}
	if b, err := os.ReadFile(abandoned); err != nil || string(b) != "partial" {
		t.Fatal("changed abandoned staging")
	}
	if err := os.Rename(abandoned, abandoned+"X"); err != nil {
		t.Fatal(err)
	}
	if _, err := Checkpoint(t.Context(), cfg, filepath.Join(t.TempDir(), "unknown")); err == nil {
		t.Fatal("ignored unknown history")
	}
}

func TestRestoreMarkerFencesUnpublishedState(t *testing.T) {
	cfg := config(t)
	f := setup(t, cfg, new(testEngine))
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := atomicWrite(filepath.Join(cfg.DataDir, "initialized"), []byte("recovering\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := Diagnostics(cfg.DataDir); !errors.Is(err, errIncompleteRestore) {
		t.Fatal("diagnosed partial state as ready")
	}
	if _, err := Checkpoint(t.Context(), cfg, filepath.Join(t.TempDir(), "unpublished")); !errors.Is(err, errIncompleteRestore) {
		t.Fatal("checkpointed unpublished state")
	}
	if s, err := Open(cfg, new(testEngine)); !errors.Is(err, errIncompleteRestore) {
		if s != nil {
			s.Close()
		}
		t.Fatalf("reopened unpublished state: %v", err)
	}
}

func TestHotHistoryOverlap(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "receipts"), 0700); err != nil {
		t.Fatal(err)
	}
	r := receipt{Operation: Operation{ID: id("op"), State: "succeeded"}, KeyHash: hash([]byte("overlap")), Status: 200}
	db := state{Receipts: map[string]*receipt{r.ID: &r}}
	for _, name := range []string{r.ID, "key-" + r.KeyHash} {
		if err := os.WriteFile(filepath.Join(root, "receipts", name), encode(r), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := checkHotHistory(t.Context(), root, db); err != nil {
		t.Fatalf("legitimate duplicate: %v", err)
	}
	r.Status = 201
	if err := checkHotHistory(t.Context(), root, db); !errors.Is(err, errGeneration) {
		t.Fatal("accepted conflicting responses")
	}
	other := r
	other.ID = id("op")
	db.Receipts = map[string]*receipt{other.ID: &other}
	if err := checkHotHistory(t.Context(), root, db); !errors.Is(err, errGeneration) {
		t.Fatal("accepted reused key")
	}
	db.Receipts[r.ID] = &r
	if err := checkHotHistory(t.Context(), t.TempDir(), db); !errors.Is(err, errGeneration) {
		t.Fatal("accepted two hot IDs for a key")
	}
}

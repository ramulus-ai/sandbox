// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Run with SANDBOX_LARGE_HISTORY=1 and a private TMPDIR on the test filesystem.
// SANDBOX_HISTORY_DAEMON optionally exercises an independently built binary.
// SANDBOX_HISTORY_LEGACY also checks rejection by a v1-only executable.
// The fixture skips individual live commits to isolate checkpoint and recovery.
// Both indexes alone exceed the original 100,000-entry volume limit.
func TestLargeHistoryRecovery(t *testing.T) {
	if os.Getenv("SANDBOX_LARGE_HISTORY") != "1" {
		t.Skip("opt-in large cold history recovery profile")
	}
	const count = 50_001
	key := func(n int) string { return fmt.Sprintf("history-%08d", n) }
	start := time.Now()
	cfg := config(t)
	engine := new(testEngine)
	f := setup(t, cfg, engine)

	// Keep the actual request fingerprints and original HTTP responses, including
	// the accepted job response, which differs from the completed job result.
	const createBody = `{"name":"history"}`
	created := f.post("volumes", key(1), createBody, 201)
	vol := field(created, "id")
	stopPath := "volumes/" + vol + "/stop"
	stopped := f.post(stopPath, key(2), "{}", 200)
	jobBody := fmt.Sprintf(`{"volumeId":%q,"command":["build"]}`, vol)
	accepted := f.post("jobs", key(count), jobBody, 202)
	job := field(accepted, "id")
	f.wait(job, "succeeded")

	// Move all three originals out of hot state so neither lookup can hit it.
	f.mu.Lock()
	originals := f.db.Receipts
	f.db.Receipts = make(map[string]*receipt)
	err := f.save()
	f.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	seed := func(n int, response string) receipt {
		t.Helper()
		for _, r := range originals {
			if r.KeyHash == hash(encode([]string{"admin", key(n)})) && r.State == "succeeded" && string(r.Response) == response {
				return *r
			}
		}
		t.Fatalf("missing completed seed for receipt %d", n)
		return receipt{}
	}
	first, stop, last := seed(1, created), seed(2, stopped), seed(count, accepted)
	record := func(n int) receipt {
		switch n {
		case 1:
			return first
		case 2:
			return stop
		case count:
			return last
		}
		r := stop
		r.ID = fmt.Sprintf("op_%032x", n)
		r.KeyHash = hash(encode([]string{r.Actor, key(n)}))
		return r
	}

	// Stream the two independent files per receipt. Regenerate the same bytes
	// for verification so the source tree can be discarded before extraction.
	history := func(dir string, write bool) Summary {
		t.Helper()
		for n := 1; n <= count; n++ {
			r := record(n)
			want := encode(r)
			for _, name := range []string{r.ID, "key-" + r.KeyHash} {
				path := filepath.Join(dir, "receipts", name)
				if write {
					if err := os.WriteFile(path, want, 0600); err != nil {
						t.Fatalf("stage receipt %d: %v", n, err)
					}
					continue
				}
				got, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(got, want) {
					t.Fatalf("restored receipt %d (%s) missing or changed: %v", n, name, err)
				}
			}
		}
		s, err := Diagnostics(dir)
		if err != nil {
			t.Fatal(err)
		}
		if s.ColdReceipts != count || s.ColdKeys != count || s.HotReceipts != 0 || s.Results != 1 {
			t.Fatalf("unexpected history: cold=%d keys=%d hot=%d results=%d", s.ColdReceipts, s.ColdKeys, s.HotReceipts, s.Results)
		}
		return s
	}
	source := history(cfg.DataDir, true)
	daemon := os.Getenv("SANDBOX_HISTORY_DAEMON")
	run := func(args ...string) RecoveryReport {
		t.Helper()
		data, err := exec.CommandContext(t.Context(), daemon, args...).Output()
		if err != nil {
			t.Fatalf("daemon %s: %v", args[0], err)
		}
		var report RecoveryReport
		var version struct {
			Catalog int `json:"catalogVersion"`
		}
		if json.Unmarshal(data, &report) != nil || json.Unmarshal(data, &version) != nil || version.Catalog != 2 {
			t.Fatal("missing v2 catalog report")
		}
		return report
	}
	t.Logf("cold=%d receiptFiles=%d historyBytes=%d fixture=%s", source.ColdReceipts, source.ColdReceipts+source.ColdKeys, source.HistoryBytes, time.Since(start))

	gen := filepath.Join(t.TempDir(), "generation")
	start = time.Now()
	var report RecoveryReport
	if daemon == "" {
		report, err = Checkpoint(t.Context(), cfg, gen)
	} else {
		data, e := exec.CommandContext(t.Context(), daemon, "-diagnostics", "-data", cfg.DataDir).Output()
		var diagnostics struct {
			Next int `json:"nextCatalogVersion"`
		}
		if e != nil || json.Unmarshal(data, &diagnostics) != nil || diagnostics.Next != 2 {
			t.Fatal("missing v2 catalog prediction")
		}
		report = run("-checkpoint", gen, "-data", cfg.DataDir)
	}
	if err != nil {
		t.Fatalf("checkpoint after %s with %d cold receipts (%d files): %v", time.Since(start), count, 2*count, err)
	}
	info, err := os.Stat(filepath.Join(gen, catalog))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("checkpoint=%s catalogBytes=%d external=%t", time.Since(start), info.Size(), daemon != "")
	if report.CatalogSHA256 == "" || report.Point.IsZero() || report.Revision != source.Revision ||
		report.ColdReceipts != count || report.Volumes != 1 || report.Results != 1 {
		t.Fatalf("incomplete checkpoint: %+v", report)
	}

	// Only the independent key and generation survive. Avoid keeping a third
	// 100,002-file tree on tmpfs alongside restore staging and the destination.
	next := config(t)
	next.KeyFile = filepath.Join(t.TempDir(), "recovery.key")
	if err := os.Rename(filepath.Join(cfg.DataDir, "recovery.key"), next.KeyFile); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(cfg.DataDir); err != nil {
		t.Fatal(err)
	}
	args := []string{"-restore-state", gen, "-expect-sha256", report.CatalogSHA256, "-key-file", next.KeyFile}
	if legacy := os.Getenv("SANDBOX_HISTORY_LEGACY"); legacy != "" {
		refused := config(t)
		cmd := exec.CommandContext(t.Context(), legacy, append(args, "-data", refused.DataDir)...)
		var exit *exec.ExitError
		if err := cmd.Run(); !errors.As(err, &exit) || exit.ExitCode() != 1 {
			t.Fatalf("expected v1-only reader rejection: %v", err)
		}
		if _, err := os.Stat(filepath.Join(refused.DataDir, "initialized")); err != nil {
			t.Fatal("reader did not reach restore staging")
		}
		if _, err := os.Stat(filepath.Join(refused.DataDir, "state.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("v1-only reader published state")
		}
		t.Log("v1-only reader rejected the generation before publishing state")
	}
	start = time.Now()
	var recovered RecoveryReport
	if daemon == "" {
		recovered, err = RestoreCheckpoint(t.Context(), next, gen, report.CatalogSHA256, "")
	} else {
		recovered = run(append(args, "-data", next.DataDir)...)
		single := config(t)
		one := run(append(args, "-data", single.DataDir, "-restore-volume", vol)...)
		summary, e := Diagnostics(single.DataDir)
		if e != nil || one.Volumes != 1 || summary.ColdReceipts != 0 || summary.ColdKeys != 0 || summary.HotReceipts != 0 || summary.Results != 0 {
			t.Fatal("history leaked into single restore")
		}
		single.KeyFile = next.KeyFile
		h := setup(t, single, engine)
		if len(h.db.Volumes) != 1 || h.db.Volumes[vol] != nil {
			t.Fatal("single restore reused identity")
		}
		for id := range h.db.Volumes {
			if h.get("volumes/"+id+"/file?path=report", 200) != "ok" {
				t.Fatal("missing single-volume report")
			}
		}
		if e := h.Close(); e != nil {
			t.Fatal(e)
		}
		t.Log("single-volume restore has fresh authority, original data and no history")
	}
	if err != nil {
		t.Fatalf("full restore after %s: %v", time.Since(start), err)
	}
	t.Logf("restore=%s fullCommandMs=%d", time.Since(start), recovered.ElapsedMS)
	if recovered.CatalogSHA256 != report.CatalogSHA256 || recovered.Revision != report.Revision ||
		!recovered.Point.Equal(report.Point) || recovered.ColdReceipts != count || recovered.Volumes != 1 || recovered.Results != 1 {
		t.Fatalf("incomplete recovery: %+v", recovered)
	}

	start = time.Now()
	g := setup(t, next, engine)
	fresh := g.token
	g.token = f.token
	g.get("operations/by-key/"+key(1), 401)
	g.token = fresh
	if g.get("volumes/"+vol+"/file?path=report", 200) != "ok" || field(g.get("jobs/"+job, 200), "stdout") != "built" {
		t.Fatal("lost workspace or completed job result")
	}
	g.mu.Lock()
	revision := g.db.Revision
	g.mu.Unlock()
	// Evenly spaced cold samples include the original create and job at both ends.
	const samples = 100
	var byKey, byID [samples]time.Duration
	for i := range samples {
		n := 1 + i*(count-1)/(samples-1)
		r := record(n)
		want := string(encode(r.Operation))
		before := time.Now()
		keyResult := g.get("operations/by-key/"+key(n), 200)
		byKey[i] = time.Since(before)
		before = time.Now()
		idResult := g.get("operations/"+r.ID, 200)
		byID[i] = time.Since(before)
		if keyResult != want || idResult != want {
			t.Fatalf("operation lookup mismatch at receipt %d", n)
		}
		path, body := stopPath, "{}"
		switch n {
		case 1:
			path, body = "volumes", createBody
		case count:
			path, body = "jobs", jobBody
		}
		req := httptest.NewRequest("POST", "/v1/"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+g.token)
		req.Header.Set("Idempotency-Key", key(n))
		w := httptest.NewRecorder()
		g.h.ServeHTTP(w, req)
		if w.Code != r.Status || w.Header().Get("X-Operation-Id") != r.ID || !bytes.Equal(w.Body.Bytes(), r.Response) {
			t.Fatalf("replay mismatch at receipt %d (HTTP %d)", n, w.Code)
		}
	}
	g.post("jobs", key(count), `{"command":["changed"]}`, 409)
	if err := g.Close(); err != nil {
		t.Fatal(err)
	}
	if engine.runs.Load() != 1 || len(g.db.Jobs) != 1 || len(g.db.Volumes) != 1 || len(g.db.Receipts) != 0 || g.db.Revision != revision {
		t.Fatalf("replay changed state: runs=%d jobs=%d volumes=%d hot=%d revision=%d want=%d",
			engine.runs.Load(), len(g.db.Jobs), len(g.db.Volumes), len(g.db.Receipts), g.db.Revision, revision)
	}
	slices.Sort(byKey[:])
	slices.Sort(byID[:])
	t.Logf("reopen and HTTP checks=%s samples=%d keyP95=%s idP95=%s runs=1", time.Since(start), samples, byKey[94], byID[94])

	start = time.Now()
	history(next.DataDir, false)
	t.Logf("verified=%d receipt files in %s", 2*count, time.Since(start))
}

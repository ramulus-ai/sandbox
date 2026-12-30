// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// Run explicitly on the reference host. Use the real archive and lookup
// paths, including the secondary indexes and both durable fsyncs per entry.
func TestHistoryProfile(t *testing.T) {
	if os.Getenv("SANDBOX_HISTORY_PROFILE") != "1" {
		t.Skip("opt-in 10,000 receipt storage profile")
	}
	cfg := config(t)
	engine := new(testEngine)
	f := setup(t, cfg, engine)
	start := time.Now()
	key := func(n int) string { return fmt.Sprintf("history-%08d", n) }
	func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		for n := 0; n < 10000; n++ {
			op := id("op")
			at := now()
			f.db.Receipts[op] = &receipt{Operation: Operation{ID: op, ResourceID: id("vol"), Action: "volume.stop", State: "succeeded", CreatedAt: at, FinishedAt: &at},
				Actor: "admin", KeyHash: hash(encode([]string{"admin", key(n)})), Fingerprint: hash([]byte(key(n))), Status: 200, Response: encode(map[string]string{"state": "stopped"})}
			if err := f.archive(); err != nil {
				t.Fatal(err)
			}
		}
		if err := f.save(); err != nil {
			t.Fatal(err)
		}
	}()
	f.Close()
	staging := time.Since(start)
	var size int64
	info, err := os.Stat(filepath.Join(cfg.DataDir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	size = info.Size()
	entries, err := os.ReadDir(filepath.Join(cfg.DataDir, "receipts"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		fi, err := entry.Info()
		if err != nil {
			t.Fatal(err)
		}
		size += fi.Size()
	}
	start = time.Now()
	g := setup(t, cfg, engine)
	open := time.Since(start)
	t.Logf("receipts=10000 hot=%d archiveFiles=%d logicalBytes=%d fixture=%s restart=%s", len(g.db.Receipts), len(entries), size, staging, open)
	if open > 5*time.Second {
		t.Error("restart budget exceeded")
	}
	for _, from := range []int{0, 9900} {
		var samples []time.Duration
		for n := from; n < from+100; n++ {
			before := time.Now()
			b := g.get("operations/by-key/"+key(n), 200)
			samples = append(samples, time.Since(before))
			if field(b, "state") != "succeeded" {
				t.Fatal("missing operation")
			}
		}
		slices.Sort(samples)
		t.Logf("first=%d samples=100 p50=%s p95=%s max=%s", from, samples[49], samples[94], samples[99])
		if samples[94] > 200*time.Millisecond {
			t.Error("receipt lookup budget exceeded")
		}
	}
}

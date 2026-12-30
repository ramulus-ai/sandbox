// SPDX-License-Identifier: AGPL-3.0-only

package evidence

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Replay the anonymized traces against the guard used by the binary.
// A missed cadence must be detected. This test makes no go-live decision.
func TestRecordedRecoveryCadence(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(os.Getenv("SANDBOX_TRACE_ROOT"), "trial-*.json"))
	if err != nil || len(files) != 3 {
		t.Fatal("missing trial traces")
	}
	for i, path := range files {
		t.Run(filepath.Base(path), func(t *testing.T) {
			b, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var rows []Drill
			if err := json.Unmarshal(b, &rows); err != nil || len(rows) != 2 {
				t.Fatal("expected a volume and a service recovery")
			}
			if rows[0].Scope != "volume" || rows[1].Scope != "service" || rows[0].CatalogSHA256 != rows[1].CatalogSHA256 ||
				!reflect.DeepEqual(rows[0].Writes, rows[1].Writes) || !rows[0].Point.Equal(rows[1].Point) || !rows[0].Fault.Equal(rows[1].Fault) {
				t.Fatal("mismatched recovery records")
			}
			var summary struct {
				Trial        int
				Mode         string
				RpoMs        int64
				Fault, Point time.Time
				Scopes       []struct {
					Ready time.Time
					RtoMs int64
				}

				CadenceMet   *bool
				MaxGapMs     int64
				MissingBytes int
				Catalog      string
			}
			raw, err := os.ReadFile(filepath.Join(filepath.Dir(path), strings.Replace(filepath.Base(path), "trial-", "summary-", 1)))
			if err != nil || json.Unmarshal(raw, &summary) != nil || summary.CadenceMet == nil || summary.Catalog != rows[0].CatalogSHA256 {
				t.Fatal("missing summary")
			}
			if summary.Trial != i+1 || len(summary.Scopes) != len(rows) || *summary.CadenceMet != (i == 1) ||
				!summary.Point.Equal(rows[0].Point) || !summary.Fault.Equal(rows[0].Fault) {
				t.Fatal("changed trial identity, timing or expected outcome")
			}
			for j, row := range rows {
				rpo, rto := row.Fault.Sub(row.Point), row.Ready.Sub(row.Fault)
				if !row.Verified || row.Busy == nil || !hexDigest.MatchString(row.CatalogSHA256) || rpo < 0 || rto <= 0 {
					t.Fatal("incomplete trial")
				}
				elapsed := summary.Scopes[j]
				if !row.Ready.Equal(elapsed.Ready) || rto.Milliseconds() != elapsed.RtoMs ||
					row.Fault.UnixMilli()-row.Point.UnixMilli() != summary.RpoMs || *row.Busy != (summary.Mode == "busy") {
					t.Fatal("inconsistent drill summary")
				}
				err := row.checkWrites()
				control := !*summary.CadenceMet
				var gap time.Duration
				var last time.Time
				lost := 0
				for _, p := range row.Writes {
					if !last.IsZero() {
						gap = max(gap, p.Confirmed.Sub(last))
					}
					last = p.Confirmed
					if p.Confirmed.After(row.Point) {
						lost += 4096
					}
					expected := p.SHA256
					if p.Confirmed.After(row.Point) {
						expected = ""
					}
					if p.RestoredSHA256 == nil || *p.RestoredSHA256 != expected {
						t.Fatal("unexpected recovered data")
					}
				}
				gap = max(gap, row.Fault.Sub(last))
				if d := gap.Milliseconds() - summary.MaxGapMs; d > 1 || d < -1 || lost != summary.MissingBytes || (gap > time.Minute) != control {
					t.Fatal("inconsistent timing or loss summary")
				}
				if control && (err == nil || !strings.Contains(err.Error(), "one minute apart")) {
					t.Fatal("the original cadence violation was not detected")
				}
				if !control && err != nil || rpo > 15*time.Minute || rto > 60*time.Minute {
					t.Fatal("cadence or recovery time outside the measured budget", err)
				}
				t.Logf("%s busy=%v RPO=%v RTO=%v cadence error=%v", row.Scope, *row.Busy, rpo, rto, err)
			}
		})
	}
}

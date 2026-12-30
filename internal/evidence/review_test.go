// SPDX-License-Identifier: AGPL-3.0-only

package evidence

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sample() Operations {
	zero := 0
	o := Operations{Capacity: 10, Volumes: 8, MinVolumeMiB: 512, Receipts: 10000, HistoryBytes: 100000, RestartMS: 5000,
		DrainSeconds: 600, Unexplained: &zero, Checks: map[string]bool{}}
	for _, key := range checks {
		o.Checks[key] = true
	}
	for range 100 {
		o.HotUs = append(o.HotUs, 1000)
		o.ColdUs = append(o.ColdUs, 200000)
	}
	start := time.Now().UTC().Add(-48 * time.Hour)
	for n := range 24 {
		o.Hours = append(o.Hours, Hour{Start: start.Add(time.Duration(n) * time.Hour), Steady: 7, Peak: 10, PeakSeconds: 300,
			ExcessRejected: 5, Valid: 1000, PlatformErrors: &zero, Unknown: &zero, CleanupPending: &zero})
	}
	for _, scope := range []string{"volume", "service"} {
		for n := range 3 {
			at := start.Add(time.Duration(n) * time.Hour)
			busy := n == 0
			point := at.Add(-15 * time.Minute)
			var writes []WriteProbe
			for i := range 15 {
				confirmed := point.Add(time.Duration(i) * time.Minute)
				digest := fmt.Sprintf("%064x", i+1)
				restored := ""
				if i == 0 {
					restored = digest
				}
				writes = append(writes, WriteProbe{Issued: confirmed.Add(-time.Millisecond), Confirmed: confirmed,
					Readback: confirmed.Add(time.Millisecond), SHA256: digest, RestoredSHA256: &restored})
			}
			o.Drills = append(o.Drills, Drill{Scope: scope, Fault: at, Point: point, Writes: writes,
				Ready: at.Add(time.Hour), Busy: &busy, Verified: true, CatalogSHA256: fmt.Sprintf("%064x", n+1)})
		}
	}
	return o
}

func TestEvidenceThresholds(t *testing.T) {
	if _, err := sample().Check(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Operations){
		func(o *Operations) { o.Hours = o.Hours[:23] },
		func(o *Operations) { o.Hours[5].Start = o.Hours[6].Start },
		func(o *Operations) { o.Hours[1].Unknown = nil },
		func(o *Operations) { o.Hours[3].ExcessRejected = 0 },
		func(o *Operations) { o.Hours[4].PeakSeconds = 299 },
		func(o *Operations) { n := 24; o.Hours[0].PlatformErrors = &n },
		func(o *Operations) {
			o.Drills[1].Point = o.Drills[1].Point.Add(-time.Second)
			o.Drills[4].Point = o.Drills[1].Point
		},
		func(o *Operations) { *o.Drills[0].Busy = false },
		func(o *Operations) { o.Drills[4] = o.Drills[3] },
		func(o *Operations) { o.Drills[5].Ready = o.Drills[5].Ready.Add(time.Second) },
		func(o *Operations) { o.Checks["rollback"] = false },
		func(o *Operations) { o.ColdUs = o.ColdUs[:99] },
		func(o *Operations) { o.RestartMS++ },
	} {
		o := sample()
		change(&o)
		if _, err := o.Check(); err == nil {
			t.Error("accepted incomplete evidence")
		}
	}
}

func TestLoadAndRecoveryMeasurements(t *testing.T) {
	for name, change := range map[string]func(*Operations){
		"drain still running": func(o *Operations) {
			start := time.Now().UTC().Add(-24*time.Hour - time.Minute)
			for i := range o.Hours {
				o.Hours[i].Start = start.Add(time.Duration(i) * time.Hour)
			}
		},
		"wrong steady target":        func(o *Operations) { o.Hours[0].Steady++ },
		"no time for steady load":    func(o *Operations) { o.Hours[0].PeakSeconds = 3600 },
		"one request for two phases": func(o *Operations) { o.Hours[0].Valid = 1 },
		"cleanup exceeds slots": func(o *Operations) {
			n := o.Capacity + 1
			o.Hours[0].CleanupPending = &n
		},
		"missing probes":    func(o *Operations) { o.Drills[0].Writes = nil },
		"unprotected point": func(o *Operations) { o.Drills[0].Writes = o.Drills[0].Writes[1:] },
		"gap before fault":  func(o *Operations) { o.Drills[1].Writes = o.Drills[1].Writes[:14] },
		"gap during copy": func(o *Operations) {
			d := &o.Drills[3]
			d.Writes[1].Confirmed = d.Writes[1].Confirmed.Add(9302 * time.Millisecond)
			d.Writes[1].Readback = d.Writes[1].Confirmed
		},
		"unordered":                    func(o *Operations) { d := &o.Drills[1]; d.Writes[2] = d.Writes[1] },
		"missing readback":             func(o *Operations) { o.Drills[0].Writes[0].Readback = time.Time{} },
		"readback after loss":          func(o *Operations) { d := &o.Drills[2]; d.Writes[14].Readback = d.Fault },
		"unknown restored marker":      func(o *Operations) { o.Drills[0].Writes[0].RestoredSHA256 = nil },
		"lost pre-point marker":        func(o *Operations) { *o.Drills[1].Writes[0].RestoredSHA256 = "" },
		"altered pre-point marker":     func(o *Operations) { *o.Drills[1].Writes[0].RestoredSHA256 = o.Drills[1].Writes[1].SHA256 },
		"unexpected post-point marker": func(o *Operations) { d := &o.Drills[0]; *d.Writes[1].RestoredSHA256 = d.Writes[1].SHA256 },
		"straddled point":              func(o *Operations) { d := &o.Drills[4]; d.Writes[1].Issued = d.Point },
		"missing busy status":          func(o *Operations) { o.Drills[1].Busy = nil },
		"non-UTC fault": func(o *Operations) {
			o.Drills[1].Fault = o.Drills[1].Fault.In(time.FixedZone("east", 3600))
		},
		"conflicting catalog point": func(o *Operations) {
			o.Drills[3].Point = o.Drills[3].Point.Add(time.Minute)
		},
		"second loss before recovery": func(o *Operations) {
			d := &o.Drills[4]
			d.Fault = d.Fault.Add(-time.Minute)
			d.Ready = d.Ready.Add(-time.Minute)
		},
	} {
		t.Run(name, func(t *testing.T) {
			o := sample()
			change(&o)
			if _, err := o.Check(); err == nil {
				t.Fatal("accepted inconsistent measurements")
			}
		})
	}

	// Concurrent volume and service restores can share a checkpoint.
	// Back-to-back losses remain distinct even when listed out of order.
	o := sample()
	o.Drills[0], o.Drills[2] = o.Drills[2], o.Drills[0]
	first := o.Drills[0].Fault
	o.Hours[0].CleanupPending = &o.Capacity
	if _, err := o.Check(); err != nil {
		t.Fatal(err)
	}
	if !o.Drills[0].Fault.Equal(first) {
		t.Fatal("check reordered the submitted drills")
	}
}

func TestVerifySyntheticPacket(t *testing.T) {
	dir := t.TempDir()
	keyFile := filepath.Join(t.TempDir(), "test.pem")
	// Ephemeral test fixture only. No release key, executable or operator data.
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	b, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: b}), 0600); err != nil {
		t.Fatal(err)
	}
	review := Review{Revision: strings.Repeat("1", 40), ImageSHA256: strings.Repeat("a", 64), Toolchain: "test fixture", Platform: "linux/amd64",
		Files: map[string]string{}, Grants: []Grant{testGrant("source.go"), testGrant("internal/")}}
	write := func(name string, data []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range required {
		data := []byte("synthetic artifact " + name)
		switch name {
		case "source.tar.gz":
			data = testSource(t, "source.go", "internal/server/state.go", "sdk/client.go")
		case "operations.json":
			data, err = json.Marshal(sample())
			if err != nil {
				t.Fatal(err)
			}
		case "sbom.json":
			data = []byte(fmt.Sprintf(`{"bomFormat":"CycloneDX","specVersion":"1.6","metadata":{"component":{"hashes":[{"alg":"SHA-256","content":"%s"}]}},"components":[{"name":"test","version":"1","licenses":[{"license":{"id":"MIT"}}]}]}`, review.Files["bundle.tar.gz"]))
		}
		review.Files[name] = fmt.Sprintf("%x", sha256.Sum256(data))
		write(name, data)
	}
	record := func() {
		b, err := json.Marshal(review)
		if err != nil {
			t.Fatal(err)
		}
		write("review.json", b)
		write("review.sig", ed25519.Sign(priv, b))
	}
	record()
	result, err := Verify(dir, keyFile)
	if err != nil || result.Valid != 24000 || result.ServiceRTOms != 3600000 {
		t.Fatal(result, err)
	}
	write("review.sig", []byte("invalid"))
	if _, err = Verify(dir, keyFile); err == nil {
		t.Fatal("invalid signature")
	}
	review.Grants[0].Commercial = false
	record()
	if _, err = Verify(dir, keyFile); err == nil {
		t.Fatal("missing commercial grant")
	}
	review.Grants[0].Commercial = true
	record()
	// A changed archive may still be fully covered by the old scopes.
	changed := testSource(t, "source.go", "internal/server/extra.go")
	write("source.tar.gz", changed)
	if _, err = Verify(dir, keyFile); err == nil || !strings.Contains(err.Error(), "wrong digest for source.tar.gz") {
		t.Fatal("accepted substituted source", err)
	}
	// Even a signed digest cannot supply missing file coverage.
	changed = testSource(t, "source.go", "internal/server/state.go", "cmd/sandboxd/main.go")
	write("source.tar.gz", changed)
	review.Files["source.tar.gz"] = fmt.Sprintf("%x", sha256.Sum256(changed))
	record()
	if _, err = Verify(dir, keyFile); err == nil || !strings.Contains(err.Error(), "cmd/sandboxd/main.go") {
		t.Fatal("missing grant for new command", err)
	}
	review.Grants = append(review.Grants, testGrant("cmd/sandboxd/"))
	record()
	if _, err = Verify(dir, keyFile); err != nil {
		t.Fatal(err)
	}
	write("sandboxd", []byte("wrong content"))
	if _, err = Verify(dir, keyFile); err == nil {
		t.Fatal("digest mismatch")
	}
}

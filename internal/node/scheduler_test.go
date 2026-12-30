// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"log"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testImage = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Real TLS sockets with a fresh test-only identity. No external service,
// workstation trust store, user certificates or Docker client files needed.
func mutualTLS(t *testing.T, h http.Handler) Config {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := func(name, kind string, b []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: b}), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test-node"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	client, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(client)
	srv := httptest.NewUnstartedServer(h)
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.TLS = &tls.Config{MinVersion: tls.VersionTLS13, ClientCAs: roots, ClientAuth: tls.RequireAndVerifyClientCert}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	state := filepath.Join(dir, "journal")
	if err = os.Mkdir(state, 0700); err != nil {
		t.Fatal(err)
	}
	return Config{Scheduler: srv.URL, NodeID: unique("node_"), StateDir: state, Runtime: "dedicated",
		Image: testImage, Socket: "/var/run/docker.sock", MaxCPUs: 1, MaxMemoryMB: 256, MaxTimeout: 120,
		CA: file("ca.pem", "CERTIFICATE", srv.Certificate().Raw), Cert: file("node.pem", "CERTIFICATE", der),
		Key: file("node.key", "PRIVATE KEY", keyDER)}
}

type fixture struct {
	t                              *testing.T
	cfg                            Config
	mu                             sync.Mutex
	offer                          Offer
	cmd                            []string
	jobID                          string
	volumeHead                     string
	fenced                         bool
	status                         string
	claimed, consumed, closed      bool
	stop, stopOnRenew, refuseRenew bool
	drop                           string
	changeGrant                    func(*Grant)
	beforeStartedReply             func(context.Context)
	startedFields                  map[string]any
	calls                          map[string]int
	final                          chan completion
	inventory                      inventory
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, status: "ready", calls: map[string]int{}, final: make(chan completion, 2), cmd: []string{"echo", "synthetic-command"}}
	f.cfg = mutualTLS(t, f)
	f.offer = Offer{AttemptID: unique("attempt_"), RunID: unique("run_"), NodeID: f.cfg.NodeID, ProjectID: "project",
		ImageDigest: testImage, Isolation: "dedicated", CPUs: 1, MemoryMB: 128, Timeout: 90, LeaseUntil: time.Now().UTC().Add(leaseSpan)}
	return f
}

func (f *fixture) count(action string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[action]
}

func (f *fixture) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.TLS == nil || r.TLS.Version != tls.VersionTLS13 || len(r.TLS.VerifiedChains) == 0 ||
		r.Method != "POST" || r.RequestURI != "/node/v1" || r.Proto != "HTTP/1.1" ||
		r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Authorization") != "" {
		f.t.Error("invalid transport")
	}
	b, err := io.ReadAll(r.Body)
	var m message
	if err != nil || strict(b, &m) != nil {
		f.t.Error("bad node request")
		w.WriteHeader(400)
		return
	}
	f.calls[m.Action]++
	if m.AttemptID != "" && m.AttemptID != f.offer.AttemptID {
		f.t.Error("wrong attempt")
	}
	var val any
	response := func(state string, clean bool) any {
		view := map[string]any{"projectId": f.offer.ProjectID, "runId": f.offer.RunID,
			"nodeId": f.offer.NodeID, "jobId": f.jobID, "state": state, "cleanup": clean}
		if m.Action == "started" {
			maps.Copy(view, f.startedFields)
		}
		return map[string]any{"accepted": true, "value": view}
	}
	switch m.Action {
	case "heartbeat":
		if m.Inventory == nil || m.Inventory.Attempts == nil || !m.Inventory.DefaultDeny || !m.Inventory.HardQuota ||
			m.Inventory.Runtime != f.cfg.Runtime || len(m.Inventory.Images) != 1 || m.Inventory.Images[0] != f.cfg.Image ||
			!identifier.MatchString(m.Inventory.BootID) {
			f.t.Error("invalid capabilities")
			w.WriteHeader(400)
			return
		}
		f.inventory = *m.Inventory
		val = f.status
	case "claim":
		if !f.claimed {
			f.claimed = true
			val = f.offer
		}
	case "orders":
		items := []order{}
		if f.claimed && !f.closed {
			action := "offer"
			if f.consumed {
				action = "observe"
			}
			if f.stop {
				action = "stop"
			}
			items = append(items, order{f.offer.AttemptID, f.offer.RunID, action, f.offer.LeaseUntil})
		}
		val = items
	case "abandon":
		if f.consumed {
			w.WriteHeader(409)
			return
		}
		f.closed = true
		val = true
	case "authorizeStart":
		if !f.claimed || f.consumed {
			f.t.Error("duplicate authorization")
			w.WriteHeader(409)
			return
		}
		f.consumed = true
		now := time.Now().UTC()
		f.offer.LeaseUntil = now.Add(min(leaseSpan, time.Duration(f.offer.Timeout)*time.Second))
		g := Grant{Offer: f.offer, Command: f.cmd, StopAt: now.Add(time.Duration(f.offer.Timeout) * time.Second), Network: "none"}
		if f.changeGrant != nil {
			f.changeGrant(&g)
		}
		val = g
	case "started":
		if !f.consumed || !jobPattern.MatchString(m.JobID) {
			f.t.Error("invalid started report")
		}
		f.jobID = m.JobID
		if f.beforeStartedReply != nil {
			f.beforeStartedReply(r.Context())
		}
		val = response("running", false)
	case "renew":
		if f.refuseRenew {
			val = map[string]any{"accepted": false, "reason": "stale_attempt"}
			break
		}
		f.offer.LeaseUntil = time.Now().UTC().Add(leaseSpan)
		val = map[string]any{"accepted": true, "value": f.offer.LeaseUntil}
		if f.stopOnRenew {
			f.stop = true
		}
	case "publishVolume":
		id, generation, prior, ok := f.offer.volume()
		expected := "null"
		if f.volumeHead != "" {
			expected = `"` + f.volumeHead + `"`
		}
		if !ok || id == "" || generation != m.Generation || prior != f.volumeHead ||
			!f.consumed || f.stop || f.closed || f.jobID == "" || f.fenced ||
			!digest.MatchString(m.Head) || string(m.Expected) != expected {
			f.t.Error("invalid volume publication")
			w.WriteHeader(409)
			return
		}
		f.volumeHead = m.Head
		val = "2"
	case "finish":
		if f.offer.VolumeID != nil && !f.fenced {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(409)
			_, _ = io.WriteString(w, `{"error":{"code":"storage_proof_required"}}`)
			return
		}
		if m.Completion == nil || !identifier.MatchString(m.Completion.Receipt) || !f.consumed || f.closed {
			f.t.Error("invalid finish")
			w.WriteHeader(409)
			return
		}
		f.closed = true
		val = response(m.Completion.Outcome, true)
		f.final <- *m.Completion
	default:
		f.t.Error("unknown node action")
		w.WriteHeader(400)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if f.drop == m.Action {
		w.WriteHeader(503)
		return
	}
	if err := json.NewEncoder(w).Encode(map[string]any{"result": val}); err != nil && r.Context().Err() == nil {
		f.t.Error(err)
	}
}

func (f *fixture) agent(t *testing.T, b Backend) *agent {
	t.Helper()
	j, err := openJournal(f.cfg.StateDir, f.cfg.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	s, err := connect(f.cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { j.dir.Close(); s.transport.CloseIdleConnections() })
	return &agent{cfg: f.cfg, bootID: "test-boot", journal: j, backend: b, control: s}
}

func TestNodeTLSOnly(t *testing.T) {
	c := mutualTLS(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/node/v1" {
			t.Error("followed redirect")
		}
		http.Redirect(w, r, "/other", 307)
	}))
	for _, url := range []string{"http://localhost", c.Scheduler + "/", "https://user@localhost", "https://host?x=1", "https://host#bad"} {
		other := c
		other.Scheduler = url
		if _, err := connect(other); err == nil {
			t.Error("invalid scheduler origin accepted")
		}
	}
	for _, kind := range []string{"redirect", "wrong_ca", "missing_client", "hostname"} {
		t.Run(kind, func(t *testing.T) {
			cfg := c
			if kind == "wrong_ca" {
				cfg.CA = c.Cert
			}
			s, err := connect(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer s.transport.CloseIdleConnections()
			if kind == "missing_client" {
				s.transport.TLSClientConfig.Certificates = nil
			}
			if kind == "hostname" {
				s.transport.TLSClientConfig.ServerName = "other.invalid"
			}
			var v any
			if s.call(context.Background(), message{Action: "claim"}, &v) == nil {
				t.Error("untrusted connection")
			}
		})
	}
	if os.Chmod(c.Key, 0644) != nil {
		t.Fatal("key permissions")
	}
	if _, err := connect(c); err == nil {
		t.Error("insecure key permissions accepted")
	}
}

func TestNodeOfferBounds(t *testing.T) {
	f := newFixture(t)
	for _, mutate := range []func(*Offer){
		func(o *Offer) { o.VolumeID = json.RawMessage(`"volume"`) },
		func(o *Offer) { o.Generation = json.RawMessage("null") },
		func(o *Offer) { o.Head = json.RawMessage(`"digest"`) },
		func(o *Offer) { o.NodeID = "other" },
		func(o *Offer) { o.ImageDigest = "sha256:" + strings.Repeat("f", 64) },
		func(o *Offer) { o.Isolation = "hardware" },
		func(o *Offer) { o.CPUs = 2 },
		func(o *Offer) { o.MemoryMB = 16 },
		func(o *Offer) { o.Timeout = 121 },
		func(o *Offer) { o.LeaseUntil = time.Now().Add(time.Minute) },
		func(o *Offer) { o.LeaseUntil = time.Now() },
	} {
		o := f.offer
		mutate(&o)
		if o.eligible(f.cfg, time.Now()) {
			t.Fatal("accepted ineligible offer")
		}
	}
}

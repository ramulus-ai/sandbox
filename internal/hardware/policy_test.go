// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSignedAllowlist(t *testing.T) {
	if b, err := Open(""); err == nil || b != nil {
		t.Fatal("enabled by default")
	}
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	p, _ := signedPolicy()
	raw, _ := json.Marshal(p)
	encode := func(b []byte) []byte { return []byte(base64.StdEncoding.EncodeToString(b)) }
	sig := encode(ed25519.Sign(key, raw))
	if _, err := verifyPolicy(raw, encode(pub), sig); err != nil {
		t.Fatal(err)
	}
	if _, err := verifyPolicy(append(raw, ' '), encode(pub), sig); err == nil {
		t.Fatal("accepted changed bytes")
	}
	if _, err := verifyPolicy(raw, encode(p.Key), sig); err == nil {
		t.Fatal("accepted wrong signer")
	}
	for name, change := range map[string]func(*policy){
		"unknown version":    func(p *policy) { p.Version++ },
		"unapproved shim":    func(p *policy) { p.Shim.Path = "/usr/bin/runc" },
		"no measurement":     func(p *policy) { p.Shim.Digest = "" },
		"remote engine":      func(p *policy) { p.Socket = "https://example.invalid" },
		"alias":              func(p *policy) { p.Verifier = p.Socket },
		"reused signer":      func(p *policy) { p.Key = pub },
		"unverified image":   func(p *policy) { p.Image = "registry.test/runner:latest" },
		"tag":                func(p *policy) { p.RepoDigest = "registry.test/runner:latest" },
		"missing provenance": func(p *policy) { p.Provenance = "" },
		"duplicate project":  func(p *policy) { p.Projects = append(p.Projects, p.Projects[0]) },
		"arbitrary secret":   func(p *policy) { p.Projects = []project{{"p", "../path"}} },
		"huge memory":        func(p *policy) { p.MemoryMB = 1 << 21 },
		"unbounded":          func(p *policy) { p.Timeout = 0 },
	} {
		t.Run(name, func(t *testing.T) {
			modified := p
			change(&modified)
			data, _ := json.Marshal(modified)
			if _, err := verifyPolicy(data, encode(pub), encode(ed25519.Sign(key, data))); err == nil {
				t.Fatal("unsafe allowlist accepted")
			}
		})
	}
}

func TestHostAdmissionFailsClosed(t *testing.T) {
	for name, change := range map[string]func(*fixture){
		"host drift":            func(f *fixture) { f.unavailable = true },
		"denied":                func(f *fixture) { f.proof = func(_ challenge, e *evidence) { e.Approved = false } },
		"expired":               func(f *fixture) { f.b.policy.ValidUntil = time.Now().Add(-time.Second) },
		"other node":            func(f *fixture) { f.c.NodeID = "different" },
		"dedicated":             func(f *fixture) { f.c.Runtime = "dedicated" },
		"other daemon":          func(f *fixture) { f.c.Socket = "/run/other.sock" },
		"oversubscribed":        func(f *fixture) { f.c.MaxCPUs = 5 },
		"unregistered":          func(f *fixture) { delete(f.info.Runtimes, kata) },
		"runc alias":            func(f *fixture) { f.info.Runtimes[kata].Path = "/usr/bin/runc" },
		"wrong shim":            func(f *fixture) { f.info.Runtimes[kata].RuntimeType = "io.containerd.runc.v2" },
		"missing engine arch":   func(f *fixture) { f.info.Architecture = "" },
		"other engine arch":     func(f *fixture) { f.info.Architecture = "s390x" },
		"legacy cgroups":        func(f *fixture) { f.info.CgroupVersion = "1" },
		"missing pids":          func(f *fixture) { f.info.PidsLimit = false },
		"swap":                  func(f *fixture) { f.info.SwapLimit = false },
		"unconfined":            func(f *fixture) { f.info.SecurityOptions = []string{"name=seccomp,profile=unconfined"} },
		"provenance":            func(f *fixture) { f.image.RepoDigests = nil },
		"digest":                func(f *fixture) { f.image.ID = sum(nil) },
		"arch":                  func(f *fixture) { f.image.Architecture = "unknown" },
		"image volume":          func(f *fixture) { f.image.Config.Volumes = map[string]json.RawMessage{"/data": json.RawMessage("{}")} },
		"untrusted environment": func(f *fixture) { f.image.Config.Env = []string{"LD_PRELOAD=foo"} },
		"image labels":          func(f *fixture) { f.image.Config.Labels = map[string]string{"io.katacontainers.config": "override"} },
		"mismatched challenge":  func(f *fixture) { f.badSignature = true },
	} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			if f.b.Check(t.Context(), f.c) != nil {
				t.Fatal("initial check")
			}
			change(f)
			if f.b.Check(t.Context(), f.c) == nil {
				t.Fatal("unsafe inventory accepted")
			}
			if _, err := f.b.Create(t.Context(), f.j, f.g); err == nil || f.x != nil {
				t.Fatal("stale check reused")
			}
		})
	}
}

func TestGrantLimitsAndIdentity(t *testing.T) {
	for name, change := range map[string]func(*fixture){
		"wrong runtime":               func(f *fixture) { f.g.Isolation = "dedicated" },
		"wrong project":               func(f *fixture) { f.g.ProjectID = "other" },
		"unlisted project":            func(f *fixture) { f.g.ProjectID = "other"; f.j.ProjectID = "other" },
		"attempt":                     func(f *fixture) { f.g.AttemptID = "x" },
		"traversal":                   func(f *fixture) { f.j.JobID = "../../other" },
		"image":                       func(f *fixture) { f.g.ImageDigest = sum(nil) },
		"network":                     func(f *fixture) { f.g.Network = "bridge" },
		"persistent":                  func(f *fixture) { f.g.VolumeID = json.RawMessage("null") },
		"partial volume":              func(f *fixture) { f.g.Head = json.RawMessage("null") },
		"stale lease":                 func(f *fixture) { f.g.LeaseUntil = time.Now(); f.j.LeaseUntil = f.g.LeaseUntil },
		"long deadline":               func(f *fixture) { f.j.StopAt = time.Now().Add(80 * time.Second); f.g.StopAt = f.j.StopAt },
		"approval expires during run": func(f *fixture) { f.b.policy.ValidUntil = f.j.StopAt.Add(-time.Second) },
		"cpu":                         func(f *fixture) { f.g.CPUs = 3 },
		"memory":                      func(f *fixture) { f.g.MemoryMB = 513 },
		"timeout":                     func(f *fixture) { f.g.Timeout = 301 },
		"command":                     func(f *fixture) { f.g.Command = []string{"a\x00b"} },
		"args":                        func(f *fixture) { f.g.Command = []string{strings.Repeat("a", 65537)} },
	} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			if err := f.b.Check(t.Context(), f.c); err != nil {
				t.Fatal(err)
			}
			change(f)
			if _, err := f.b.Create(t.Context(), f.j, f.g); err == nil || f.x != nil {
				t.Fatal("ineligible grant accepted")
			}
		})
	}
}

func TestGateTamperingBeforeStart(t *testing.T) {
	for name, change := range map[string]func(*container){
		"runc":          func(x *container) { x.HostConfig.Runtime = "runc" },
		"network":       func(x *container) { x.HostConfig.NetworkMode = "bridge" },
		"network alias": func(x *container) { x.NetworkSettings.Networks = map[string]json.RawMessage{"bridge": nil} },
		"host ipc":      func(x *container) { x.HostConfig.IpcMode = "host" },
		"host pid":      func(x *container) { x.HostConfig.PidMode = "host" },
		"host bind":     func(x *container) { x.HostConfig.Binds = []string{"/:/host"} },
		"volume": func(x *container) {
			x.Mounts = append(x.Mounts, struct{ Type, Destination string }{"volume", "/workspace"})
		},
		"capability": func(x *container) { x.HostConfig.CapAdd = []string{"SYS_ADMIN"} },
		"privileged": func(x *container) { x.HostConfig.Privileged = true },
		"device":     func(x *container) { x.HostConfig.DeviceRequests = []json.RawMessage{json.RawMessage("{}")} },
		"root":       func(x *container) { x.Config.User = "0" },
		"writable":   func(x *container) { x.HostConfig.ReadonlyRootfs = false },
		"cpu":        func(x *container) { x.HostConfig.CpuQuota = 0 },
		"swap":       func(x *container) { x.HostConfig.MemorySwap = -1 },
		"disk":       func(x *container) { x.HostConfig.Tmpfs["/tmp"] = "rw" },
		"logging":    func(x *container) { x.HostConfig.LogConfig.Type = "json-file" },
		"entrypoint": func(x *container) { x.Path = "/bin/sh" },
		"restart":    func(x *container) { x.HostConfig.RestartPolicy.Name = "always" },
		"label":      func(x *container) { x.Config.Labels[attemptKey] = "other" },
	} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			f.created()
			change(f.x)
			if f.b.Start(t.Context(), f.j) == nil || f.start != 0 || f.frame.Len() != 0 {
				t.Fatal("unsafe gate started")
			}
		})
	}
}

func TestLateOrInvalidLeaseNeverReleasesPayload(t *testing.T) {
	for name, bad := range map[string]func(*evidence){
		"expired":         func(e *evidence) { e.ValidUntil = time.Now().Add(-time.Second) },
		"unlimited":       func(e *evidence) { e.ValidUntil = time.Now().Add(time.Hour) },
		"no lease":        func(e *evidence) { e.Lease = "" },
		"no VM":           func(e *evidence) { e.VM = "" },
		"no watchdog":     func(e *evidence) { e.WatchUntil = time.Time{} },
		"lease drift":     func(e *evidence) { e.WatchUntil = e.WatchUntil.Add(time.Second) },
		"oversized lease": func(e *evidence) { e.Secret = make([]byte, 4097) },
		"missing secret":  func(e *evidence) { e.Secret = nil },
		"no review":       func(e *evidence) { e.HostReview = "" },
	} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			f.created()
			f.proof = func(q challenge, e *evidence) {
				if q.Action == "lease" {
					bad(e)
				}
			}
			if f.b.Start(t.Context(), f.j) == nil || f.start != 1 || f.frame.Len() != 0 {
				t.Fatal("released payload without approval")
			}
			if f.b.Start(t.Context(), f.j) == nil || f.start != 1 {
				t.Fatal("replayed attempt")
			}
		})
	}
}

func TestDeliveryFailureAndRenewalBinding(t *testing.T) {
	f := setup(t)
	f.created()
	f.denyAttach = true
	if f.b.Start(t.Context(), f.j) == nil || f.b.Start(t.Context(), f.j) == nil || f.start != 1 ||
		!slices.Equal(f.actions, []string{"ready", "ready", "ready", "lease"}) {
		t.Fatal("retried uncertain delivery")
	}
	if _, err := f.b.Remove(t.Context(), f.j); err != nil {
		t.Fatal(err)
	}
	f = setup(t)
	f.running()
	f.j.LeaseUntil = f.j.LeaseUntil.Add(time.Second)
	f.proof = func(q challenge, e *evidence) {
		if q.Action == "renew" {
			e.VM = "other"
		}
	}
	if _, err := f.b.State(t.Context(), f.j); err == nil {
		t.Fatal("watchdog changed identity")
	}
}

func TestQuarantineOnInconclusiveRemoval(t *testing.T) {
	for name, change := range map[string]func(*fixture){
		"not deleted": func(f *fixture) { f.stick = true },
		"wrong 404":   func(f *fixture) { f.bool404 = true },
		"signature":   func(f *fixture) { f.badSignature = true },
		"receipt":     func(f *fixture) { f.proof = func(_ challenge, e *evidence) { e.Receipt = "malformed receipt" } },
		"key":         func(f *fixture) { f.proof = func(_ challenge, e *evidence) { e.Revoked = false } },
		"VM":          func(f *fixture) { f.proof = func(_ challenge, e *evidence) { e.Erased = false } },
		"unrecorded":  func(f *fixture) { f.proof = func(_ challenge, e *evidence) { e.Recorded = false } },
	} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			f.running()
			change(f)
			if proof, err := f.b.Remove(t.Context(), f.j); err == nil || proof != "" || f.b.slot == nil {
				t.Fatal("released slot")
			}
			another := f.j
			another.ContainerID = ""
			another.JobID = "job_" + strings.Repeat("2", 32)
			if _, err := f.b.Create(t.Context(), another, f.g); err == nil {
				t.Fatal("reused quarantine")
			}
		})
	}
}

func TestForeignGuestNeverDeleted(t *testing.T) {
	f := setup(t)
	f.created()
	f.x.Config.Labels[ownerKey] = "foreign"
	if _, err := f.b.Inventory(t.Context(), f.j.NodeID); err == nil {
		t.Fatal("foreign inventory")
	}
	if _, err := f.b.Remove(t.Context(), f.j); err == nil || f.deletes != 0 {
		t.Fatal("deleted without ownership")
	}
}

func TestPinnedDaemonConfig(t *testing.T) {
	p, _ := signedPolicy()
	valid := []byte(`{"runtimes":{"sandbox-kata":{"runtimeType":"/opt/kata/bin/containerd-shim-kata-v2"}}}`)
	p.Daemon.Digest = sum(valid)
	if !p.acceptsDaemon(valid) || p.acceptsDaemon(append(valid, ' ')) {
		t.Fatal("daemon digest validation")
	}
	for _, raw := range []string{
		`{"runtimes":{"sandbox-kata":{"path":"/usr/bin/runc"}}}`,
		`{"runtimes":{"sandbox-kata":{"runtimeType":"io.containerd.runc.v2"}}}`,
		`{"runtimes":{"sandbox-kata":{"runtimeType":"/opt/kata/bin/containerd-shim-kata-v2","options":{}}}}`,
		`{"runtimes":{},"Runtimes":{"sandbox-kata":{"runtimeType":"/opt/kata/bin/containerd-shim-kata-v2"}}}`,
	} {
		p.Daemon.Digest = sum([]byte(raw))
		if p.acceptsDaemon([]byte(raw)) {
			t.Fatal("unsafe registration accepted")
		}
	}
	var approval evidence
	if decode([]byte(`{"approved":false,"approved":true}`), &approval) == nil {
		t.Fatal("ambiguous signature input")
	}
}

// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/hardware/guest"
	"github.com/ramulus-ai/sandbox/internal/node"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type fixture struct {
	t                                                                 *testing.T
	b                                                                 *Backend
	key                                                               ed25519.PrivateKey
	c                                                                 node.Config
	g                                                                 node.Grant
	j                                                                 node.Job
	info                                                              engineInfo
	image                                                             imageInfo
	x                                                                 *container
	calls, actions                                                    []string
	challenge                                                         challenge
	unavailable, loseCreate, denyAttach, badSignature, stick, bool404 bool
	proof                                                             func(challenge, *evidence)
	frame                                                             bytes.Buffer
	start                                                             int
	deletes                                                           int
}

func (f *fixture) bootID() (string, error) { return "test-boot", nil }
func (f *fixture) verify(_ context.Context, _ policy, _ string) error {
	if f.unavailable {
		return errHost
	}
	return nil
}

func signedPolicy() (policy, ed25519.PrivateKey) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	p := policy{Version: 1, Node: "node-a", Socket: "/run/docker.sock", Verifier: "/run/verifier.sock", Key: pub,
		ValidUntil: time.Now().Add(time.Hour), CPUs: 4, MemoryMB: 1024, Timeout: 600,
		Daemon:     artifact{"/etc/docker/daemon.json", sum([]byte("daemon"))},
		Shim:       artifact{"/opt/kata/bin/containerd-shim-kata-v2", sum([]byte("shim"))},
		KataConfig: artifact{"/etc/kata-containers/configuration.toml", sum([]byte("config"))},
		Image:      sum([]byte("reviewed")), RepoDigest: "registry.test/build/runner@" + sum([]byte("manifest")),
		Provenance: "review-17", Projects: []project{{"project-a", "build-token"}, {"public", ""}}}
	return p, key
}

func setup(t *testing.T) *fixture {
	t.Helper()
	p, key := signedPolicy()
	now := time.Now().UTC()
	c := node.Config{Runtime: "hardware", NodeID: p.Node, Socket: p.Socket, Image: p.Image,
		MaxCPUs: 2, MaxMemoryMB: 512, MaxTimeout: 300}
	j := node.Job{Runtime: "hardware", NodeID: p.Node, AttemptID: "attempt-1", ProjectID: "project-a",
		RunID: "run-1", JobID: "job_" + strings.Repeat("1", 32), LeaseUntil: now.Add(15 * time.Second), StopAt: now.Add(58 * time.Second)}
	g := node.Grant{Offer: node.Offer{AttemptID: j.AttemptID, NodeID: p.Node, RunID: j.RunID, ProjectID: j.ProjectID,
		LeaseUntil: j.LeaseUntil, ImageDigest: p.Image, Isolation: "hardware", CPUs: 1, MemoryMB: 256, Timeout: 60},
		Command: []string{"build", "only-in-guest"}, StopAt: j.StopAt, Network: "none"}
	data, _ := json.Marshal(p)
	f := &fixture{t: t, c: c, g: g, j: j, key: key,
		image: imageInfo{p.Image, "linux", runtime.GOARCH, []string{p.RepoDigest}, &imageConfig{}},
		info: engineInfo{OSType: "linux", Architecture: runtime.GOARCH, CgroupVersion: "2", CgroupDriver: "systemd", MemoryLimit: true,
			SwapLimit: true, CpuCfsPeriod: true, CpuCfsQuota: true, PidsLimit: true, NCPU: 4, MemTotal: 4 << 30,
			SecurityOptions: []string{"name=seccomp,profile=builtin"}, Runtimes: map[string]*runtimeInfo{kata: {}}}}
	f.b = &Backend{policy: p, policyID: sum(data), host: f, engine: roundTrip(f.engine), verifier: roundTrip(f.attest)}
	return f
}

func (f *fixture) created() {
	f.t.Helper()
	if err := f.b.Check(f.t.Context(), f.c); err != nil {
		f.t.Fatal(err)
	}
	id, err := f.b.Create(f.t.Context(), f.j, f.g)
	if err != nil || !engineID.MatchString(id) {
		f.t.Fatalf("creation failed %v", err)
	}
	f.j.ContainerID = id
}

func (f *fixture) running() {
	f.t.Helper()
	f.created()
	if err := f.b.Start(f.t.Context(), f.j); err != nil {
		f.t.Fatal(err)
	}
}

func response(status int, value any) *http.Response {
	data, _ := json.Marshal(value)
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(bytes.NewReader(data))}
}

func (f *fixture) attest(r *http.Request) (*http.Response, error) {
	data, _ := io.ReadAll(r.Body)
	var q challenge
	if r.Method != "POST" || r.URL.Path != "/hardware/v1" || json.Unmarshal(data, &q) != nil ||
		q.Policy != f.b.policyID || q.Image != f.c.Image || q.Node != f.c.NodeID || q.Boot != "test-boot" ||
		q.RepoDigest != f.b.policy.RepoDigest || q.Provenance != f.b.policy.Provenance ||
		q.Nonce == f.challenge.Nonce || len(q.Nonce) != 64 || bytes.Contains(data, []byte("only-in-guest")) {
		f.t.Fatal("unexpected challenge")
	}
	f.actions = append(f.actions, q.Action)
	f.challenge = q
	e := evidence{Approved: true, ValidUntil: time.Now().Add(10 * time.Second), HostReview: "boot-review"}
	switch q.Action {
	case "ready":
	case "lease", "renew":
		if q.Attempt != f.j.AttemptID || q.Run != f.j.RunID || q.Project != f.j.ProjectID ||
			q.Job != f.j.JobID || q.Container != f.j.ContainerID || f.start != 1 || f.x == nil {
			f.t.Fatal("unbound execution lease")
		}
		e.VM = "vm-1"
		e.Lease = "lease-1"
		e.WatchUntil, _ = time.Parse(time.RFC3339Nano, q.LeaseUntil)
		if q.Action == "lease" && q.SecretRef != "" {
			e.Secret = []byte("synthetic")
		}
	case "destroy":
		if q.Job != f.j.JobID || q.Attempt != f.j.AttemptID || f.x != nil {
			f.t.Fatal("unconfirmed guest removal")
		}
		e.Erased, e.Revoked, e.Recorded = true, true, true
		e.Receipt = "proof-1"
	default:
		f.t.Fatal("unknown verifier action")
	}
	if f.proof != nil {
		f.proof(q, &e)
	}
	reply, _ := json.Marshal(e)
	if f.badSignature {
		data = append(data, ' ')
	}
	sig := ed25519.Sign(f.key, signedBytes(data, reply))
	res := response(200, e)
	res.Header.Set("X-Sandbox-Signature", base64.StdEncoding.EncodeToString(sig))
	return res, nil
}

type channel struct {
	io.Reader
	io.Writer
}

func (channel) Close() error { return nil }

func (f *fixture) engine(r *http.Request) (*http.Response, error) {
	if err := r.Context().Err(); err != nil {
		return nil, err
	}
	path := strings.TrimPrefix(r.URL.RequestURI(), api)
	call := r.Method + " " + path
	f.calls = append(f.calls, call)
	id := strings.Repeat("c", 64)
	switch call {
	case "GET /info":
		return response(200, f.info), nil
	case "GET /images/" + f.c.Image + "/json":
		return response(200, f.image), nil
	case "GET /containers/json?all=1":
		rows := []any{}
		if f.x != nil {
			rows = append(rows, map[string]any{"Id": f.x.ID, "Labels": f.x.Config.Labels, "Names": []string{f.x.Name}})
		}
		return response(200, rows), nil
	case "POST /containers/create?name=" + name(f.j):
		data, _ := io.ReadAll(r.Body)
		var s createRequest
		if json.Unmarshal(data, &s) != nil || bytes.Contains(data, []byte("only-in-guest")) ||
			bytes.Contains(data, []byte("synthetic")) || bytes.Contains(data, []byte("build-token")) ||
			s.HostConfig.Runtime != kata || s.HostConfig.NetworkMode != "none" || s.User != guestUser ||
			len(s.HostConfig.Binds)+len(s.HostConfig.Mounts)+len(s.Volumes) != 0 ||
			s.HostConfig.Memory != 256<<20 || s.HostConfig.MemorySwap != 256<<20 ||
			s.HostConfig.CpuQuota != 100000 || !s.HostConfig.ReadonlyRootfs || s.HostConfig.PidsLimit != 128 {
			f.t.Fatal("unsafe engine request")
		}
		f.x = &container{ID: id, Name: "/" + name(f.j), Image: s.Image, Path: s.Entrypoint[0], Args: s.Cmd,
			Config: s.gateConfig, HostConfig: s.HostConfig, State: node.ProcessState{Status: "created"}}
		if f.loseCreate {
			return nil, io.ErrUnexpectedEOF
		}
		return response(201, map[string]any{"Id": id}), nil
	case "GET /containers/" + id + "/json", "GET /containers/" + name(f.j) + "/json":
		if f.x != nil {
			return response(200, f.x), nil
		}
		ref := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/json")
		if f.bool404 {
			return response(404, map[string]string{"message": "API disabled"}), nil
		}
		return response(404, map[string]string{"message": "No such container: " + ref}), nil
	case "POST /containers/" + id + "/start":
		f.start++
		f.x.State = node.ProcessState{Status: "running", StartedAt: time.Now()}
		return response(204, nil), nil
	case "POST /containers/" + id + "/attach?stream=1&stdin=1&stdout=1":
		if f.challenge.Action != "lease" || r.Header.Get("Upgrade") != "tcp" {
			f.t.Fatal("unauthorized attach")
		}
		ack := []byte(guest.Started)
		if f.denyAttach {
			ack = nil
		}
		res := response(101, nil)
		res.Header.Set("Upgrade", "tcp")
		res.Body = channel{bytes.NewReader(frame(ack)), &f.frame}
		return res, nil
	case "DELETE /containers/" + id + "?force=1&v=0":
		f.deletes++
		if !f.stick {
			f.x = nil
		}
		return response(204, nil), nil
	default:
		f.t.Fatal("unexpected engine action", call)
	}
	return nil, errEngine
}

func frame(payload []byte) []byte {
	header := make([]byte, 8)
	header[0] = 1
	binary.BigEndian.PutUint32(header[4:], uint32(len(payload)))
	return append(header, payload...)
}

func TestOneShotExecutionAndAttestedRemoval(t *testing.T) {
	f := setup(t)
	ctx := t.Context()
	f.created()
	if f.start != 0 || f.frame.Len() != 0 {
		t.Fatal("create launched job")
	}
	ids, err := f.b.Inventory(ctx, f.j.NodeID)
	if err != nil || !slices.Equal(ids, []string{f.j.ContainerID}) {
		t.Fatal("inert guest missing")
	}
	f.g.Command[1] = "mutated"
	if err := f.b.Start(ctx, f.j); err != nil {
		t.Fatal(err)
	}
	var p guest.Launch
	payload := f.frame.Bytes()
	if int(binary.BigEndian.Uint32(payload)) != len(payload)-4 || json.Unmarshal(payload[4:], &p) != nil ||
		string(p.Secret) != "synthetic" || p.Command[1] != "only-in-guest" || p.MemoryMB != 256 ||
		f.b.slot.grant.Command != nil || f.challenge.SecretRef != "build-token" {
		t.Fatal("incorrect one-shot frame")
	}
	if f.b.Start(ctx, f.j) == nil || f.start != 1 {
		t.Fatal("replayed launch")
	}
	f.j.LeaseUntil = f.j.LeaseUntil.Add(5 * time.Second)
	state, err := f.b.State(ctx, f.j)
	if err != nil || state.Status != "running" || f.challenge.Action != "renew" || f.challenge.Lease != "lease-1" {
		t.Fatal("missing renewal", err)
	}
	code := 17
	f.x.State.ExitCode = &code
	f.x.State.Status = "exited"
	f.x.State.FinishedAt = time.Now()
	if state, err = f.b.State(ctx, f.j); err != nil || *state.ExitCode != code {
		t.Fatal("exit missing")
	}
	receipt, err := f.b.Remove(ctx, f.j)
	if err != nil || receipt != "proof-1" || f.challenge.VM != "vm-1" || f.challenge.Lease != "lease-1" || f.deletes != 1 || f.b.slot != nil ||
		!slices.Equal(f.actions, []string{"ready", "ready", "ready", "lease", "renew", "destroy"}) {
		t.Fatal("wrong evidence sequence", f.actions, err)
	}
}

func TestSecretFreeProject(t *testing.T) {
	f := setup(t)
	f.j.ProjectID, f.g.ProjectID = "public", "public"
	f.running()
	var p guest.Launch
	if json.Unmarshal(f.frame.Bytes()[4:], &p) != nil || len(p.Secret) != 0 || f.challenge.SecretRef != "" {
		t.Fatal("unexpected secret")
	}
}

func TestLostCreateAndRestartRecovery(t *testing.T) {
	f := setup(t)
	ctx := t.Context()
	f.loseCreate = true
	if f.b.Check(ctx, f.c) != nil {
		t.Fatal("check")
	}
	if id, err := f.b.Create(ctx, f.j, f.g); err == nil || id != "" || f.x == nil {
		t.Fatal("ambiguous create")
	}
	fresh := &Backend{policy: f.b.policy, policyID: f.b.policyID, engine: f.b.engine, verifier: f.b.verifier, host: f}
	if fresh.Start(ctx, f.j) == nil {
		t.Fatal("replayed on recovery")
	}
	id := f.x.ID
	proof, err := fresh.Remove(ctx, f.j)
	if err != nil || proof == "" || f.challenge.Container != id || f.deletes != 1 || f.start != 0 {
		t.Fatal("lookup by journal identity failed")
	}
	if proof, err := fresh.Remove(ctx, f.j); err != nil || proof == "" || f.deletes != 1 {
		t.Fatal("non-idempotent cleanup")
	}
}

func TestNoGrantStillNeedsIndependentAbsence(t *testing.T) {
	f := setup(t)
	f.j.StopAt = time.Time{}
	f.badSignature = true
	if proof, err := f.b.Remove(t.Context(), f.j); err == nil || proof != "" || f.b.slot == nil {
		t.Fatal("missing authority proof")
	}
	f.badSignature = false
	if proof, err := f.b.Remove(t.Context(), f.j); err != nil || proof != "proof-1" {
		t.Fatal("absence not recognized")
	}
}

func TestUpgradeUsesRealHTTPAndHonorsCancellation(t *testing.T) {
	for _, interrupt := range []bool{false, true} {
		t.Run(fmt.Sprint(interrupt), func(t *testing.T) {
			f := setup(t)
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			client, server := net.Pipe()
			defer server.Close()
			done := make(chan error, 1)
			go func() {
				reader := bufio.NewReader(server)
				req, err := http.ReadRequest(reader)
				if err != nil || req.Header.Get("Upgrade") != "tcp" || req.Method != "POST" {
					done <- errors.New("upgrade missing")
					return
				}
				_, err = io.WriteString(server, "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
				var n uint32
				if err != nil || binary.Read(reader, binary.BigEndian, &n) != nil || n == 0 {
					done <- errors.New("empty frame")
					return
				}
				if _, err = io.CopyN(io.Discard, reader, int64(n)); err != nil {
					done <- err
					return
				}
				if interrupt {
					cancel()
				} else {
					_, err = server.Write(append(frame([]byte("sta")), frame([]byte("rted\n"))...))
				}
				done <- err
			}()
			tr := localHTTP("unused")
			tr.DialContext = func(context.Context, string, string) (net.Conn, error) { return client, nil }
			f.b.engine = tr
			err := f.b.deliver(ctx, "id", guest.Launch{Command: []string{"true"}, CPUs: 1, MemoryMB: 32,
				AdmitUntil: f.j.LeaseUntil, StopAt: f.j.StopAt})
			if (err != nil) != interrupt {
				t.Fatal("unexpected delivery result", err)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		})
	}
}

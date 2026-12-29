// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type testEngine struct {
	runs             atomic.Int32
	blocked, offline atomic.Bool
}

func (e *testEngine) Check(context.Context) error {
	if e.offline.Load() {
		return errors.New("offline")
	}
	return nil
}
func (e *testEngine) Run(ctx context.Context, s runner.Spec) (runner.Result, error) {
	e.runs.Add(1)
	if s.Network != "none" || s.Pids < 1 || s.OutputBytes < 1 || s.CPUs != 1 {
		return runner.Result{}, errors.New("bad limits")
	}
	if s.Command[0] == "hold" {
		<-ctx.Done()
		return runner.Result{ExitCode: -1}, ctx.Err()
	}
	if err := os.WriteFile(filepath.Join(s.Workspace, "report"), []byte("ok"), 0600); err != nil {
		return runner.Result{}, err
	}
	return runner.Result{Stdout: "built"}, nil
}
func (e *testEngine) Cleanup(context.Context, string) error {
	if e.blocked.Load() {
		return errors.New("unknown")
	}
	return nil
}

type fixture struct {
	*Server
	h     http.Handler
	token string
	t     *testing.T
}

func setup(t *testing.T, cfg Config, e *testEngine) *fixture {
	t.Helper()
	s, err := Open(cfg, e)
	if err != nil {
		t.Fatal(err)
	}
	token, err := os.ReadFile(filepath.Join(cfg.DataDir, "admin.token"))
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{s, s.Handler(http.NotFoundHandler(), http.NotFoundHandler()), strings.TrimSpace(string(token)), t}
	t.Cleanup(func() {
		if s.ctx.Err() == nil {
			s.Close()
		}
	})
	return f
}
func config(t *testing.T) Config {
	cfg := Defaults()
	cfg.DataDir = filepath.Join(t.TempDir(), "state")
	return cfg
}
func (f *fixture) request(method, path, key, body string, status int) string {
	f.t.Helper()
	r := httptest.NewRequest(method, "/v1/"+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+f.token)
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != status {
		f.t.Errorf("%s %s returned %d, want %d", method, path, w.Code, status)
	}
	return w.Body.String()
}
func (f *fixture) post(path, key, body string, status int) string {
	f.t.Helper()
	return f.request("POST", path, key, body, status)
}
func (f *fixture) get(path string, status int) string {
	f.t.Helper()
	return f.request("GET", path, "", "", status)
}
func field(body, name string) string {
	var fields map[string]any
	json.Unmarshal([]byte(body), &fields)
	s, _ := fields[name].(string)
	return s
}
func (f *fixture) volume() string {
	return field(f.post("volumes", "create-001", `{"name":"persist"}`, 201), "id")
}
func (f *fixture) wait(id, want string) string {
	f.t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		b := f.get("jobs/"+id, 200)
		if field(b, "state") == want {
			return b
		}
		time.Sleep(time.Millisecond * 5)
	}
	f.t.Fatalf("job %s did not reach %s", id, want)
	return ""
}

func TestReconnectAndSingleWriter(t *testing.T) {
	cfg := config(t)
	e := new(testEngine)
	f := setup(t, cfg, e)
	if other, err := Open(cfg, e); err == nil {
		other.Close()
		t.Fatal("second writer accepted")
	}
	v := f.volume()
	job := fmt.Sprintf(`{"volumeId":%q,"command":["hold"]}`, v)
	first := f.post("jobs", "start-001", job, 202)
	key := field(first, "id")
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if f.post("jobs", "start-001", job, 202) != first {
				t.Error("replay changed")
			}
		}()
	}
	wg.Wait()
	if e.runs.Load() > 1 {
		t.Fatal("duplicate launch")
	}
	f.post("jobs", "start-001", `{"command":["changed"]}`, 409)
	f.post("jobs", "start-002", job, 409)
	f.post("volumes/"+v+"/stop", "stop-001", "{}", 409)
	f.post("volumes/"+v+"/snapshots", "before-001", "{}", 409)
	f.post("jobs/"+key+"/cancel", "cancel-001", "{}", 200)
	f.wait(key, "canceled")
	j := f.post("jobs", "build-001", strings.Replace(job, "hold", "build", 1), 202)
	if got := f.wait(field(j, "id"), "succeeded"); field(got, "stdout") != "built" {
		t.Error("result missing")
	}
	if f.get("volumes/"+v+"/file?path=report", 200) != "ok" {
		t.Error("missing file")
	}
	f.post("volumes/"+v+"/stop", "stop-002", "{}", 200)
	f.Close()
	f = setup(t, cfg, e)
	if field(f.get("volumes/"+v, 200), "state") != "stopped" {
		t.Error("stop lost")
	}
	if f.get("volumes/"+v+"/file?path=report", 200) != "ok" {
		t.Error("persistence")
	}
	if field(f.get("operations/by-key/build-001", 200), "id") != field(j, "operationId") {
		t.Error("receipt lost")
	}
	if f.post("jobs", "build-001", strings.Replace(job, "hold", "build", 1), 202) != j {
		t.Error("restart replay")
	}
	if field(f.get("jobs/"+field(j, "id"), 200), "stdout") != "built" {
		t.Error("output lost")
	}
}

func TestMigrationAndAuthorization(t *testing.T) {
	cfg := config(t)
	cfg.BackupDir = t.TempDir()
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	path := "volumes/" + v
	f.request("PUT", path+"/file?path=src%2Fwork", "input-001", "uncommitted", 200)
	f.request("PUT", path+"/file?path=src%2Fwork", "input-001", "other", 409)
	f.request("PUT", path+"/file?path=..%2Fsecret", "input-002", "bad", 400)
	arch := f.get(path+"/export", 200)
	snap := field(f.post(path+"/snapshots", "snap-001", "{}", 201), "id")
	if strings.Contains(arch, "uncommitted") {
		t.Fatal("backup contains plaintext")
	}
	params := fmt.Sprintf(`{"name":"tablet","ttlSeconds":600,"volumeId":%q}`, v)
	c := f.post("credentials", "device-001", params, 201)
	token := field(c, "token")
	if token == "" || strings.Contains(f.post("credentials", "device-001", params, 409), token) {
		t.Fatal("issued secret handling")
	}
	b, _ := os.ReadFile(filepath.Join(cfg.DataDir, "state.json"))
	if bytes.Contains(b, []byte(token)) || bytes.Contains(b, []byte(f.token)) {
		t.Error("secret stored in journal")
	}
	other := field(f.post("volumes", "create-002", `{"name":"private"}`, 201), "id")
	admin := f.token
	f.token = token
	f.get(path, 200)
	f.get("credentials", 403)
	f.get("volumes/"+other, 404)
	f.post("jobs", "job-open", `{"command":["try"]}`, 403)
	f.post(path+"/delete", "delete-001", `{"confirm":"anything"}`, 403)
	f.token = admin
	f.post("credentials/"+field(c, "id")+"/revoke", "revoke-001", "{}", 200)
	f.token = token
	f.get(path, 401)
	f.token = admin
	f.post(path+"/delete", "delete-002", "{}", 400)
	f.request("DELETE", path, "", "", 405)
	f.post(path+"/delete", "delete-003", fmt.Sprintf(`{"confirm":%q}`, v), 200)
	f.get(path, 404)
	f.Close()
	f = setup(t, cfg, new(testEngine))
	f.token = token
	f.get("info", 401)
	f.Close()
	next := config(t)
	next.KeyFile = filepath.Join(cfg.DataDir, "recovery.key")
	next.BackupDir = cfg.BackupDir
	g := setup(t, next, new(testEngine))
	restored := field(g.post("snapshots/"+snap+"/restore", "new-host", `{"name":"restored"}`, 201), "id")
	imported := field(g.post("volumes/import?name=copy", "import-001", arch, 201), "id")
	for _, key := range []string{restored, imported} {
		if key == v || g.get("volumes/"+key+"/file?path=src%2Fwork", 200) != "uncommitted" {
			t.Fatal("migration lost data")
		}
	}
	g.post("volumes/import?name=broken", "import-002", arch[:len(arch)-1], 422)
	g.token = token
	g.get("info", 401)
}

func TestLimitTimeoutAndFence(t *testing.T) {
	cfg := config(t)
	cfg.Limits.Concurrent = 1
	cfg.Limits.Volumes = 1
	e := new(testEngine)
	f := setup(t, cfg, e)
	v := f.volume()
	f.post("volumes", "create-002", `{"name":"extra"}`, 409)
	f.get("volumes/"+v, 200)
	for i, body := range []string{`{"command":["x"],"cpus":2}`, `{"command":["x"],"network":"all"}`, `{"command":["x"],"timeoutSeconds":-1}`, `{"image":"evil"}`} {
		f.post("jobs", fmt.Sprintf("invalid-%d", i), body, 400)
	}
	run := f.post("jobs", "timeout-1", `{"command":["hold"],"timeoutSeconds":1}`, 202)
	f.post("jobs", "over-001", `{"command":["work"]}`, 429)
	f.wait(field(run, "id"), "timed_out")
	entries, _ := os.ReadDir(f.store.Root)
	if len(entries) != 1 {
		t.Error("scratch leak")
	}
	e.blocked.Store(true)
	j := f.post("jobs", "fence-001", fmt.Sprintf(`{"command":["write"],"volumeId":%q}`, v), 202)
	f.wait(field(j, "id"), "recovery")
	f.post("volumes/"+v+"/stop", "stop-003", "{}", 409)
	f.Close()
	f = setup(t, cfg, e)
	f.get("volumes/"+v+"/files", 409)
	e.blocked.Store(false)
	f.sweep()
	f.get("volumes/"+v+"/files", 200)
	e.offline.Store(true)
	f.post("jobs", "offline-1", `{"command":["write"]}`, 503)
	f.get("volumes/"+v+"/files", 200)
}

func TestAutomaticRetention(t *testing.T) {
	cfg := config(t)
	cfg.BackupDir = t.TempDir()
	cfg.Retain = 1
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	f.sweep()
	manual := field(f.post("volumes/"+v+"/snapshots", "snap-001", "{}", 201), "id")
	for i := 0; i < 2; i++ {
		f.mu.Lock()
		f.db.Volumes[v].LastBackupAt = nil
		f.mu.Unlock()
		f.sweep()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.db.Snapshots) != 2 || f.db.Snapshots[manual] == nil {
		t.Error("retention removed wrong backup")
	}
}

func TestMissingBackupStoreDoesNotFallBackToPrimaryDisk(t *testing.T) {
	cfg := config(t)
	cfg.BackupDir = filepath.Join(t.TempDir(), "mounted")
	if err := os.Mkdir(cfg.BackupDir, 0700); err != nil {
		t.Fatal(err)
	}
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	f.sweep()
	f.sweep()
	if len(f.db.Snapshots) != 1 {
		t.Fatal("unchanged workspace backed up again")
	}
	if err := os.Rename(cfg.BackupDir, cfg.BackupDir+".offline"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(cfg.BackupDir, 0700); err != nil {
		t.Fatal(err)
	}
	f.post("volumes/"+v+"/snapshots", "lost-mount", "{}", 503)
	files, _ := os.ReadDir(cfg.BackupDir)
	if len(files) != 0 {
		t.Fatal("backup fell through to the bare mountpoint")
	}
	old := now().Add(-16 * time.Minute)
	f.mu.Lock()
	f.db.Volumes[v].DirtySince = &old
	f.mu.Unlock()
	f.post("volumes", "lag-check", `{"name":"blocked"}`, 503)
	f.get("volumes/"+v+"/export", 200)
	if !strings.Contains(f.get("usage", 200), `"admissionPaused":true`) {
		t.Fatal("monitor missed pause")
	}
	if err := os.Remove(cfg.BackupDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(cfg.BackupDir+".offline", cfg.BackupDir); err != nil {
		t.Fatal(err)
	}
	f.post("volumes/"+v+"/snapshots", "retry-snap", "{}", 201)
	f.post("volumes", "lag-fixed", `{"name":"ok"}`, 201)
}

func TestRejectedUnknownStateAndFailedCommit(t *testing.T) {
	cfg := config(t)
	f := setup(t, cfg, new(testEngine))
	v := f.volume()
	if err := os.Rename(filepath.Join(cfg.DataDir, "state.json"), filepath.Join(cfg.DataDir, "old")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(cfg.DataDir, "state.json"), 0700); err != nil {
		t.Fatal(err)
	}
	f.post("jobs", "broken-state", `{"command":["write"]}`, 503)
	f.Close()
	if err := os.Remove(filepath.Join(cfg.DataDir, "state.json")); err != nil {
		t.Fatal(err)
	}
	if srv, err := Open(cfg, new(testEngine)); err == nil {
		srv.Close()
		t.Fatal("recreated state on data loss")
	}
	if err := os.Rename(filepath.Join(cfg.DataDir, "old"), filepath.Join(cfg.DataDir, "state.json")); err != nil {
		t.Fatal(err)
	}
	f = setup(t, cfg, new(testEngine))
	f.get("volumes/"+v, 200)
	if len(f.db.Jobs) > 0 {
		t.Fatal("job admitted without receipt")
	}
}

func TestColdReceipts(t *testing.T) {
	f := setup(t, config(t), new(testEngine))
	v := f.volume()
	f.mu.Lock()
	for i := 0; i < 512; i++ {
		key := id("op")
		f.db.Receipts[key] = &receipt{Operation: Operation{ID: key, CreatedAt: now(), State: "succeeded"}}
	}
	f.mu.Unlock()
	f.post("volumes/"+v+"/stop", "archive-trigger", "{}", 200)
	if got := f.volume(); got != v {
		t.Fatal("archived key replay created a second volume")
	}
	op := f.get("operations/by-key/create-001", 200)
	if field(f.get("operations/"+field(op, "id"), 200), "resourceId") != v {
		t.Fatal("archive lost operation")
	}
}

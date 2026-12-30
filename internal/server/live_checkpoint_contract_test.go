// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	contractGeneration = "checkpoint-0123456789abcdef0123456789abcdef"
	contractHold       = `{"command":["hold"]}`
)

func checkpointContractConfig(t *testing.T) Config {
	t.Helper()
	cfg := config(t)
	cfg.BackupDir = filepath.Join(filepath.Dir(cfg.DataDir), "backups")
	if err := os.Mkdir(cfg.BackupDir, 0700); err != nil {
		t.Fatal(err)
	}
	return cfg
}

type contractCheckpoint struct {
	cancel context.CancelFunc
	done   chan struct{}
	report RecoveryReport
	err    error
}

func startContractCheckpoint(t *testing.T, s *Server, generation string) *contractCheckpoint {
	t.Helper()
	return startTimedCheckpoint(t, s, generation, 20*time.Second)
}

func startTimedCheckpoint(t *testing.T, s *Server, generation string, timeout time.Duration) *contractCheckpoint {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	call := &contractCheckpoint{cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(call.done)
		call.report, call.err = s.LiveCheckpoint(ctx, generation)
	}()
	// Join before the fixture closes the server, including on early test failure.
	t.Cleanup(func() {
		cancel()
		select {
		case <-call.done:
		case <-time.After(5 * time.Second):
			t.Errorf("checkpoint %q did not return after cancellation", generation)
		}
	})
	return call
}

func (c *contractCheckpoint) wait(t *testing.T, limit time.Duration) (RecoveryReport, error) {
	t.Helper()
	select {
	case <-c.done:
		return c.report, c.err
	case <-time.After(limit):
		t.Fatalf("checkpoint did not return within %s", limit)
		return RecoveryReport{}, nil
	}
}

func TestLiveCheckpointRequiresNewExternalGeneration(t *testing.T) {
	reject := func(s *Server, name string) {
		t.Helper()
		if _, err := startContractCheckpoint(t, s, name).wait(t, 2*time.Second); err == nil {
			t.Fatalf("accepted invalid checkpoint destination %q", name)
		}
	}
	reject(setup(t, config(t), new(testEngine)).Server, contractGeneration)

	nested := config(t)
	nested.BackupDir = filepath.Join(nested.DataDir, "backups")
	if err := os.MkdirAll(nested.BackupDir, 0700); err != nil {
		t.Fatal(err)
	}
	// Open can reject the nested directory before a checkpoint is requested.
	if s, err := Open(nested, new(testEngine)); err == nil {
		t.Cleanup(func() { s.Close() })
		reject(s, contractGeneration)
	}

	cfg := checkpointContractConfig(t)
	f := setup(t, cfg, new(testEngine))
	path := filepath.Join(cfg.BackupDir, contractGeneration)
	for _, name := range []string{
		"", strings.TrimPrefix(contractGeneration, "checkpoint-"),
		contractGeneration[:len(contractGeneration)-1], contractGeneration + "0",
		strings.Replace(contractGeneration, "a", "A", 1), strings.Replace(contractGeneration, "a", "g", 1),
		"./" + contractGeneration, "../" + contractGeneration, path,
	} {
		reject(f.Server, name)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	reject(f.Server, contractGeneration)
}

func (f *fixture) contractCheckpointStatus() (bool, string) {
	f.t.Helper()
	var usage struct {
		AdmissionPaused bool `json:"admissionPaused"`
		Operator        struct {
			Phase string `json:"checkpointPhase"`
		} `json:"operator"`
	}
	if err := json.Unmarshal([]byte(f.get("usage", 200)), &usage); err != nil {
		f.t.Fatal(err)
	}
	return usage.AdmissionPaused, usage.Operator.Phase
}

func (f *fixture) drainHeldJob(engine *testEngine) (string, *contractCheckpoint) {
	f.t.Helper()
	job := f.post("jobs", "hold-job", contractHold, 202)
	call := startContractCheckpoint(f.t, f.Server, contractGeneration)
	deadline := time.After(5 * time.Second)
	poll := time.NewTicker(5 * time.Millisecond)
	defer poll.Stop()
	for {
		paused, phase := f.contractCheckpointStatus()
		if paused && phase == "draining" && engine.runs.Load() == 1 {
			return job, call
		}
		select {
		case <-call.done:
			f.t.Fatalf("checkpoint returned with an active job: %v", call.err)
		case <-deadline:
			f.t.Fatalf("waiting for drain: admissionPaused=%t checkpointPhase=%q runs=%d", paused, phase, engine.runs.Load())
		case <-poll.C:
		}
	}
}

func (f *fixture) expectCheckpointBusy(path, key, body string) {
	f.t.Helper()
	r := httptest.NewRequestWithContext(f.t.Context(), "POST", "/v1/"+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+f.token)
	r.Header.Set("Idempotency-Key", key)
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	var response struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		f.t.Fatal(err)
	}
	if op := w.Header().Get("X-Operation-Id"); w.Code != 429 || response.Error.Code != "checkpoint_busy" || op != "" {
		f.t.Fatalf("POST %s during drain: status=%d code=%q operation=%q", path, w.Code, response.Error.Code, op)
	}
	f.get("operations/by-key/"+key, 404)
}

func TestLiveCheckpointDrainsAndRestores(t *testing.T) {
	cfg := checkpointContractConfig(t)
	engine := new(testEngine)
	f := setup(t, cfg, engine)
	volumeID := f.volume()
	issued := f.post("credentials", "issue-device", `{"name":"tablet","ttlSeconds":600}`, 201)
	deviceID := field(issued, "id")
	device := *f
	device.token = field(issued, "token")
	device.get("info", 200)

	job, call := f.drainHeldJob(engine)
	id := field(job, "id")
	const other = "checkpoint-fedcba9876543210fedcba9876543210"
	if _, err := startContractCheckpoint(t, f.Server, other).wait(t, 2*time.Second); err == nil {
		t.Fatal("overlapping checkpoint succeeded")
	}
	if field(f.get("jobs/"+id, 200), "state") != "running" {
		t.Fatal("job did not stay active during drain")
	}
	if f.volume() != volumeID || f.post("jobs", "hold-job", contractHold, 202) != job {
		t.Fatal("drain changed a completed or running operation's admission response")
	}
	const volume = `{"name":"later"}`
	f.expectCheckpointBusy("volumes", "new-volume", volume)
	f.expectCheckpointBusy("jobs", "new-job-1", `{"command":["build"]}`)
	f.post("credentials/"+deviceID+"/revoke", "revoke-device", "{}", 200)
	device.get("info", 401)
	select {
	case <-call.done:
		t.Fatalf("checkpoint returned before job cancellation: %v", call.err)
	default:
	}
	f.post("jobs/"+id+"/cancel", "cancel-job", "{}", 200)
	report, err := call.wait(t, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	settled := f.get("jobs/"+id, 200)
	var result Job
	if err := json.Unmarshal([]byte(settled), &result); err != nil {
		t.Fatal(err)
	}
	if result.ID != id || result.State != "canceled" || !result.Cleanup || result.FinishedAt == nil {
		t.Fatalf("checkpoint returned with job state=%q cleanup=%t finishedAt=%v", result.State, result.Cleanup, result.FinishedAt)
	}
	f.post("volumes", "new-volume", volume, 201)
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	next := config(t)
	next.KeyFile = filepath.Join(cfg.DataDir, "recovery.key")
	recovered, err := RestoreCheckpoint(t.Context(), next, filepath.Join(cfg.BackupDir, contractGeneration), report.CatalogSHA256, "")
	if err != nil {
		t.Fatal(err)
	}
	if report.Results != 1 || recovered.Results != 1 || recovered.Volumes != 1 ||
		recovered.Revision != report.Revision || recovered.DevicesDisabled != 1 {
		t.Fatalf("inconsistent recovery: checkpoint=%+v restore=%+v", report, recovered)
	}
	g := setup(t, next, engine)
	for _, token := range []string{f.token, device.token} {
		old := *g
		old.token = token
		old.get("info", 401)
	}
	var devices struct {
		Items []Credential `json:"items"`
	}
	if err := json.Unmarshal([]byte(g.get("credentials", 200)), &devices); err != nil {
		t.Fatal(err)
	}
	if len(devices.Items) != 1 || devices.Items[0].ID != deviceID || !devices.Items[0].Revoked {
		t.Fatal("restored device missing or still active")
	}
	// Restore disables all devices. The receipt proves this revocation was in the checkpoint.
	revoke := g.get("operations/by-key/revoke-device", 200)
	if field(revoke, "state") != "succeeded" || field(revoke, "resourceId") != deviceID || field(revoke, "action") != "credential.revoke" {
		t.Fatal("missing revocation from the drain")
	}
	g.get("operations/by-key/new-volume", 404)
	g.get("operations/by-key/new-job-1", 404)
	if g.get("jobs/"+id, 200) != settled {
		t.Fatal("restored job differs from the settled job")
	}
	var op Operation
	if err := json.Unmarshal([]byte(g.get("operations/by-key/hold-job", 200)), &op); err != nil {
		t.Fatal(err)
	}
	if op.ID != field(job, "operationId") || op.ResourceID != id || op.State != "failed" || op.Error != "canceled" {
		t.Fatal("restored admission receipt disagrees with the canceled job")
	}
	if g.post("jobs", "hold-job", contractHold, 202) != job {
		t.Fatal("recovered replay changed the original admission response")
	}
	// Join any mistakenly launched execution before checking the run count.
	if err := g.Close(); err != nil {
		t.Fatal(err)
	}
	if got := engine.runs.Load(); got != 1 {
		t.Fatalf("hold job ran %d times, want once across both servers", got)
	}
}

func TestLiveCheckpointCancellationResumesAdmission(t *testing.T) {
	cfg := checkpointContractConfig(t)
	engine := new(testEngine)
	f := setup(t, cfg, engine)
	job, call := f.drainHeldJob(engine)
	id := field(job, "id")
	const build = `{"command":["build"]}`
	f.expectCheckpointBusy("jobs", "next-job", build)
	call.cancel()
	if _, err := call.wait(t, 5*time.Second); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceling checkpoint returned %v, want context.Canceled", err)
	}
	if paused, phase := f.contractCheckpointStatus(); paused || phase == "draining" {
		t.Fatalf("still fenced after cancellation: admissionPaused=%t checkpointPhase=%q", paused, phase)
	}
	next := field(f.post("jobs", "next-job", build, 202), "id")
	if next == "" {
		t.Fatal("previously refused key did not admit a new job")
	}
	f.wait(next, "succeeded")
	if field(f.get("jobs/"+id, 200), "state") != "running" {
		t.Fatal("canceling the checkpoint also stopped the active job")
	}
	f.post("jobs/"+id+"/cancel", "cancel-job", "{}", 200)
	f.wait(id, "canceled")
	if _, err := os.Lstat(filepath.Join(cfg.BackupDir, contractGeneration)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected no generation after cancellation, got %v", err)
	}
}

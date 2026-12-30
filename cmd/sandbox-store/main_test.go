// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestExplicitProvisioning(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	common := []string{"-root", root, "-node-id", "node", "-project-id", "project", "-location", "site"}
	var result bytes.Buffer
	call := func(args ...string) error {
		result.Reset()
		return run(t.Context(), args, &result, io.Discard)
	}
	initArgs := append([]string{"init"}, common...)
	if call() == nil || call("fence") == nil || call("init", "-root", root) == nil {
		t.Fatal("unguarded CLI")
	}
	if err := call(initArgs...); err != nil || !json.Valid(result.Bytes()) {
		t.Fatal(err)
	}
	if err := call(initArgs...); err == nil {
		t.Fatal("second init accepted")
	}
	args := append([]string{"verify"}, common...)
	args = append(args, "-state-dir", filepath.Dir(root), "-attempt-id", "a", "-volume-id", "v", "-generation", "1")
	if call(args...) == nil {
		t.Fatal("missing expected head accepted")
	}
	args = append(args, "-head", "empty")
	if call(args...) == nil || result.Len() != 0 {
		t.Fatal("missing evidence accepted")
	}
}

// This opt-in test queries the dedicated local engine read-only. The simulated
// authorization was lost before checkout, so there is deliberately no job.
func TestRemovedOnLocalDocker(t *testing.T) {
	engine := os.Getenv("SANDBOX_TEST_STORE_ENGINE")
	if engine == "" {
		t.Skip("requires dedicated local Docker daemon ID")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{root, dir} {
		if err := os.Chmod(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	var id [16]byte
	rand.Read(id[:])
	suffix := fmt.Sprintf("%x", id[:])
	attempt := "attempt_" + suffix
	common := []string{"-root", root, "-node-id", "node_" + suffix, "-project-id", "project", "-location", "site"}
	if err = run(t.Context(), append([]string{"init"}, common...), io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(map[string]any{"nodeId": "node_" + suffix, "projectId": "project", "volumeId": "v", "volumeGeneration": "1",
		"runId": "run_" + suffix, "attemptId": attempt, "jobId": "job_" + suffix, "runtime": "dedicated", "engineId": engine,
		"leaseUntil": time.Now().UTC(), "phase": "cleaned", "completion": map[string]any{
			"outcome": "interrupted", "durationMs": nil, "cleanupReceipt": "cleanup_" + suffix, "cleanupMs": 0}})
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{"version": 1, "data": json.RawMessage(b), "checksum": fmt.Sprintf("%x", sha256.Sum256(b))})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, fmt.Sprintf("%x.json", sha256.Sum256([]byte(attempt)))), data, 0600); err != nil {
		t.Fatal(err)
	}
	args := append([]string{"verify"}, common...)
	args = append(args, "-state-dir", dir, "-attempt-id", attempt, "-volume-id", "v", "-generation", "1", "-head", "empty")
	var result bytes.Buffer
	if err = run(t.Context(), args, &result, io.Discard); err != nil {
		t.Fatal(err)
	}
	var proof struct {
		ManualFence struct{ AttemptID, Method, Receipt string }
	}
	if json.Unmarshal(result.Bytes(), &proof) != nil || proof.ManualFence.AttemptID != attempt ||
		proof.ManualFence.Method != "storage_revoked" || proof.ManualFence.Receipt == "" {
		t.Fatal("missing proof")
	}
}

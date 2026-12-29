// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ramulus-ai/sandbox/sdk"
)

func TestPipelineAndReadOnlyResume(t *testing.T) {
	const report = "Build passed\nArtifact: release-42\nChecks: syntax, release label\n"
	var submissions atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer ci-device" {
			t.Error("unexpected credential")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/jobs":
			submissions.Add(1)
			var job sdk.JobRequest
			err := json.NewDecoder(r.Body).Decode(&job)
			if err != nil || job.VolumeID != "" || job.CPUs != 1 || job.MemoryMB != 128 || job.TimeoutSeconds != 30 || len(job.Command) != 5 || job.Command[4] != source || r.Header.Get("Idempotency-Key") != "ci-request" {
				t.Error("invalid job request", job, err)
			}
			w.Header().Set("X-Operation-Id", "op")
			w.WriteHeader(202)
			io.WriteString(w, `{"id":"build1","state":"running","operationId":"op"}`)
		case "GET /v1/jobs/build1":
			json.NewEncoder(w).Encode(sdk.Job{ID: "build1", State: "succeeded", Stdout: report, Cleanup: true})
		case "GET /v1/jobs/incomplete":
			io.WriteString(w, `{"id":"incomplete","state":"succeeded","stdout":"partial","cleanup":false}`)
		default:
			t.Error(r.Method, r.URL.Path)
		}
	}))
	defer s.Close()
	t.Setenv("SANDBOX_URL", s.URL)
	t.Setenv("SANDBOX_TOKEN", "ci-device")
	dir := t.TempDir()
	var log bytes.Buffer
	for _, id := range []string{"", "build1"} {
		path := filepath.Join(dir, "report"+id)
		if err := pipeline(t.Context(), &log, "ci-request", id, path); err != nil {
			t.Fatal(err)
		}
		if b, err := os.ReadFile(path); err != nil || string(b) != report {
			t.Fatal("unexpected report", err)
		}
	}
	if submissions.Load() != 1 || !strings.Contains(log.String(), "--job build1") {
		t.Fatal("wrong submission count or recovery hint", log.String())
	}
	bad := filepath.Join(dir, "incomplete")
	if err := pipeline(t.Context(), &log, "", "incomplete", bad); err == nil {
		t.Error("accepted unconfirmed cleanup")
	}
	if _, err := os.Stat(bad); !os.IsNotExist(err) {
		t.Error("saved incomplete report")
	}
}

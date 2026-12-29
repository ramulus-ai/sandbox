// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestSecondDeviceRestoresAndChecksDraft(t *testing.T) {
	var mu sync.Mutex
	keys := map[string]bool{}
	var saved string
	var stopped, snapshotted bool
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method != "GET" {
			key := r.Header.Get("Idempotency-Key")
			if key == "" || keys[key] {
				t.Error("missing or reused key")
			}
			keys[key] = true
			w.Header().Set("X-Operation-Id", "op-"+key)
		}
		wantToken := "Bearer editor"
		if strings.HasPrefix(r.URL.Path, "/v1/snapshots/") || strings.HasPrefix(r.URL.Path, "/v1/volumes/restored") {
			wantToken = "Bearer recovery-device"
		}
		if r.Header.Get("Authorization") != wantToken {
			t.Error("wrong device credential")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/volumes":
			io.WriteString(w, `{"id":"original","state":"stopped"}`)
		case "POST /v1/volumes/original/wake":
			io.WriteString(w, `{"id":"original","state":"ready"}`)
		case "PUT /v1/volumes/original/file":
			data, _ := io.ReadAll(r.Body)
			saved = string(data)
			if saved != draft || r.URL.Query().Get("path") != filename {
				t.Error("incorrect draft upload")
			}
			io.WriteString(w, `{"path":"draft.txt","size":50}`)
		case "POST /v1/volumes/original/stop":
			if saved == "" {
				t.Error("stopped before saving")
			}
			stopped = true
			io.WriteString(w, `{"id":"original","state":"stopped"}`)
		case "POST /v1/volumes/original/snapshots":
			if !stopped {
				t.Error("snapshot before stop")
			}
			snapshotted = true
			io.WriteString(w, `{"id":"snap","volumeId":"original"}`)
		case "POST /v1/snapshots/snap/restore":
			if !snapshotted {
				t.Error("missing snapshot")
			}
			io.WriteString(w, `{"id":"restored","state":"stopped"}`)
		case "POST /v1/snapshots/bad/restore":
			io.WriteString(w, `{"id":"restored-bad","state":"stopped"}`)
		case "GET /v1/volumes/restored/file":
			if r.URL.Query().Get("path") != filename {
				t.Error("incorrect file requested")
			}
			io.WriteString(w, saved)
		case "GET /v1/volumes/restored-bad/file":
			io.WriteString(w, "outdated")
		default:
			t.Error("unexpected request", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer s.Close()
	t.Setenv("SANDBOX_URL", s.URL)
	t.Setenv("SANDBOX_TOKEN", "editor")
	var log bytes.Buffer
	id, err := save(t.Context(), &log)
	if err != nil || id != "snap" {
		t.Fatal(id, err)
	}
	t.Setenv("SANDBOX_TOKEN", "recovery-device")
	if err := restore(t.Context(), &log, id); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(log.String(), "volume wake restored") {
		t.Error("missing recovery instructions", log.String())
	}
	if err := restore(t.Context(), &log, "bad"); err == nil || !strings.Contains(err.Error(), "differs") {
		t.Error("failed to detect corrupted draft", err)
	}
}

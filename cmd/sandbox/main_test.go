// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ramulus-ai/sandbox/sdk"
)

func service(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("APPDATA", dir)
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	t.Setenv("SANDBOX_URL", s.URL)
	t.Setenv("SANDBOX_TOKEN", "test-admin")
	t.Setenv("SANDBOX_TOKEN_FILE", "")
	return s.URL
}

func cli(t *testing.T, want int, input string, args ...string) (string, string) {
	t.Helper()
	var out, stderr bytes.Buffer
	a := app{in: strings.NewReader(input), out: &out, errOut: &stderr}
	got := a.execute(t.Context(), args)
	if got != want {
		t.Fatalf("%v returned %d, expected %d\nstdout %s\nstderr %s", args, got, want, out.String(), stderr.String())
	}
	return out.String(), stderr.String()
}

func contains(t *testing.T, data string, fragments ...string) {
	t.Helper()
	for _, s := range fragments {
		if !strings.Contains(data, s) {
			t.Errorf("missing %q in %q", s, data)
		}
	}
}

func privateFile(t *testing.T, path string) string {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0077 != 0 {
		t.Errorf("file readable by others, mode %v", info.Mode())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestQuickstart(t *testing.T) {
	const report = "Ramulus Sandbox build report\nBuilt index.html (25 bytes)\nTitle check passed\n"
	var posts atomic.Int32
	service(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-admin" {
			t.Error("missing admin token")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/jobs":
			posts.Add(1)
			var req sdk.JobRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.VolumeID != "" || !slices.Equal(req.Command, []string{"sh", "-c", demoBuild}) {
				t.Error("invalid disposable build request", err)
			}
			if len(r.Header.Get("Idempotency-Key")) < 8 {
				t.Error("missing generated key")
			}
			w.Header().Set("X-Operation-Id", "build-op")
			w.WriteHeader(202)
			io.WriteString(w, `{"id":"job01","operationId":"build-op","state":"running"}`)
		case "GET /v1/jobs/job01":
			json.NewEncoder(w).Encode(sdk.Job{ID: "job01", OperationID: "build-op", State: "succeeded", Stdout: report, Cleanup: true})
		default:
			t.Error(r.RequestURI)
		}
	})
	t.Chdir(t.TempDir())
	if err := os.Mkdir("data", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("data/admin.token", []byte("test-admin\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SANDBOX_TOKEN", "")
	t.Setenv("SANDBOX_TOKEN_FILE", "data/admin.token")
	out, stderr := cli(t, 0, "", "demo", "--out", "build-report.txt")
	contains(t, out, "build-report.txt", "exit 0", "cleanup confirmed")
	contains(t, stderr, "build-op", "sandbox job wait job01")
	if privateFile(t, "build-report.txt") != report {
		t.Fatal("wrong report bytes")
	}
	out, stderr = cli(t, 0, "", "job", "wait", "job01", "--out", "resumed.txt", "--json")
	if !json.Valid([]byte(out)) || stderr != "" || privateFile(t, "resumed.txt") != report || posts.Load() != 1 {
		t.Fatal("resume failed", out, stderr)
	}
	cli(t, 1, "", "demo", "--out", "build-report.txt")
	if posts.Load() != 1 {
		t.Fatal("submitted another build despite existing output")
	}
	_, stderr = cli(t, 1, "", "job", "wait", "job01", "--out", "build-report.txt")
	contains(t, stderr, "sandbox job wait job01")
	if privateFile(t, "build-report.txt") != report {
		t.Fatal("overwrote report")
	}
}

func TestIncompleteDemoPreservesDisk(t *testing.T) {
	for _, test := range []struct {
		name    string
		job     sdk.Job
		message string
	}{
		{"cleanup", sdk.Job{State: "succeeded", Stdout: "lost"}, "cleanup unconfirmed"},
		{"truncated", sdk.Job{State: "succeeded", Cleanup: true, Stdout: "partial", Truncated: true}, "truncated"},
		{"failed", sdk.Job{State: "failed", Cleanup: true, ExitCode: 7, Stderr: "compile error"}, "exit 7"},
		{"empty", sdk.Job{State: "succeeded", Cleanup: true}, "nonempty"},
		{"timeout", sdk.Job{State: "timed_out", Cleanup: true, ExitCode: 124}, "timed_out"},
	} {
		t.Run(test.name, func(t *testing.T) {
			service(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "POST" {
					w.Header().Set("X-Operation-Id", "op")
					io.WriteString(w, `{"id":"j","state":"running"}`)
					return
				}
				j := test.job
				j.ID = "j"
				json.NewEncoder(w).Encode(j)
			})
			path := filepath.Join(t.TempDir(), "report")
			out, stderr := cli(t, 1, "", "demo", "--out", path)
			contains(t, out+stderr, test.message)
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("left an incomplete report")
			}
		})
	}
}

func TestRunDetachAndWait(t *testing.T) {
	var starts atomic.Int32
	service(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/jobs":
			starts.Add(1)
			var req sdk.JobRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.VolumeID != "vol" || req.CPUs != 2 || req.MemoryMB != 128 || req.TimeoutSeconds != 10 || !slices.Equal(req.Command, []string{"echo", "--json", "two words", "--", "$HOME"}) {
				t.Error("unexpected guest args", req, err)
			}
			if r.Header.Get("Idempotency-Key") != "key-retry" {
				t.Error("lost key")
			}
			w.Header().Set("X-Operation-Id", "submitted")
			io.WriteString(w, `{"id":"j","state":"running"}`)
		case "GET /v1/jobs/j":
			io.WriteString(w, `{"id":"j","state":"succeeded","stdout":"ok\n","exitCode":0,"cleanup":true,"image":"test-image","network":"none","cpus":2,"memoryMB":128,"timeoutSeconds":10}`)
		default:
			t.Error(r.RequestURI)
		}
	})
	out, stderr := cli(t, 0, "", "--json", "run", "--key", "key-retry", "--volume", "vol", "--timeout", "10", "--cpus", "2", "--memory-mb", "128", "--detach", "--", "echo", "--json", "two words", "--", "$HOME")
	if !json.Valid([]byte(out)) || stderr != "" {
		t.Fatal(out, stderr)
	}
	contains(t, out, "submitted", "key-retry", `"id":"j"`)
	out, stderr = cli(t, 0, "", "job", "wait", "j")
	if out != "ok\n" || starts.Load() != 1 {
		t.Fatal("did not resume original job")
	}
	contains(t, stderr, "cleanup confirmed")
	_, stderr = cli(t, 0, "", "job", "get", "j")
	contains(t, stderr, "test-image", "2 CPUs", "128 MB", "10s", "network none")
}

func TestWaitDeadlineReturnsRecoveryHint(t *testing.T) {
	service(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("unexpected mutation")
		}
		io.WriteString(w, `{"id":"original","state":"running"}`)
	})
	_, stderr := cli(t, 1, "", "job", "wait", "original", "--wait-timeout", "15ms", "--json")
	if !json.Valid([]byte(stderr)) {
		t.Fatal(stderr)
	}
	contains(t, stderr, `"jobId":"original"`, "sandbox job wait original")
}

func TestLoginAndCredentialLifecycle(t *testing.T) {
	var created, revoked atomic.Bool
	serverURL := service(t, func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if strings.Contains(r.RequestURI, "secret") {
			t.Error("secret in URI")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /healthz":
			if auth != "" {
				t.Error("credential on anonymous health request")
			}
			io.WriteString(w, "ok")
		case "POST /v1/credentials":
			if auth != "Bearer test-admin" {
				t.Error("expected admin credential")
			}
			var req sdk.CredentialRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Name != "tablet" || req.TTLSeconds != 3600 || req.VolumeID != "project" {
				t.Errorf("unexpected credential scope %+v %v", req, err)
			}
			w.Header().Set("X-Operation-Id", "op-device")
			if created.Swap(true) {
				io.WriteString(w, `{"id":"device","volumeId":"project"}`)
				return
			}
			io.WriteString(w, `{"id":"device","volumeId":"project","token":"device-secret"}`)
		case "GET /v1/info":
			if auth != "Bearer device-secret" || revoked.Load() {
				w.WriteHeader(401)
				io.WriteString(w, `{"error":{"code":"unauthorized","message":"access denied"}}`)
				return
			}
			io.WriteString(w, `{"version":"1.0","credentialId":"device","volumeId":"project","isolation":"container","network":"none","features":["jobs","files"],"limits":{"volumes":4}}`)
		case "POST /v1/credentials/device/revoke":
			revoked.Store(true)
			w.Header().Set("X-Operation-Id", "op-revoked")
			io.WriteString(w, `{"id":"device","revoked":true}`)
		default:
			t.Error("unexpected request", r.RequestURI)
		}
	})
	dir := t.TempDir()
	p := filepath.Join(dir, "device.token")
	args := []string{"credential", "create", "tablet", "--volume", "project", "--ttl", "1h", "--json", "--key", "device-01", "--out", p}
	out, stderr := cli(t, 0, "", args...)
	if privateFile(t, p) != "device-secret\n" || !json.Valid([]byte(out)) || strings.Contains(out+stderr, "secret") {
		t.Fatal("credential delivery failed")
	}
	contains(t, out, "project", "op-device")
	args[len(args)-1] = p + ".second"
	_, stderr = cli(t, 1, "", args...)
	contains(t, stderr, "token_unavailable", "sandbox credential revoke device")
	if _, err := os.Stat(p + ".second"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("replay left a token file")
	}
	t.Setenv("SANDBOX_TOKEN", "")
	out, stderr = cli(t, 0, "", "login", "--token-file", p)
	contains(t, out, "Logged in", "Volume scope project", "Isolation container", "network none", "jobs, files", "4 volumes")
	if strings.Contains(out+stderr, "secret") {
		t.Fatal("credential printed")
	}
	store, err := loginPath()
	if err != nil {
		t.Fatal(err)
	}
	contains(t, privateFile(t, store), serverURL)
	t.Setenv("SANDBOX_URL", "")
	cli(t, 0, "", "info")
	_, stderr = cli(t, 1, "", "info", "--url", serverURL+"/other")
	contains(t, stderr, "different server")
	t.Setenv("SANDBOX_URL", serverURL)
	cli(t, 1, "invalid\n", "login", "--token-stdin")
	cli(t, 0, "", "info") // failed login preserved the working credential
	cli(t, 0, "device-secret\n", "login", "--token-stdin")
	t.Setenv("SANDBOX_TOKEN", "test-admin")
	cli(t, 0, "", "credential", "revoke", "device")
	t.Setenv("SANDBOX_TOKEN", "")
	_, stderr = cli(t, 1, "", "info")
	contains(t, stderr, "unauthorized", "sandbox login")
	cli(t, 0, "", "logout")
	if _, err := os.Stat(store); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("login still present")
	}
	cli(t, 1, "", "info")
	t.Setenv("SANDBOX_TOKEN_FILE", filepath.Join(dir, "missing"))
	cli(t, 0, "", "health")
}

func TestFilesAndDeletionSafety(t *testing.T) {
	const payload = "x\x00\xff"
	service(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "PUT /v1/volumes/v/file":
			data, err := io.ReadAll(r.Body)
			if err != nil || string(data) != payload || r.URL.Query().Get("path") != "a b" {
				t.Error("bad upload")
			}
			w.Header().Set("X-Operation-Id", "put")
			io.WriteString(w, `{"path":"a b","size":3}`)
		case "GET /v1/volumes/v/file", "GET /v1/volumes/v/export":
			if r.URL.Query().Get("path") == "broken" {
				w.Header().Set("Content-Length", "20")
			}
			io.WriteString(w, payload)
		case "POST /v1/volumes/import":
			data, _ := io.ReadAll(r.Body)
			if string(data) != payload || r.URL.Query().Get("name") != "recovered" {
				t.Error("bad import")
			}
			w.Header().Set("X-Operation-Id", "restored")
			io.WriteString(w, `{"id":"v2","state":"stopped"}`)
		case "GET /v1/volumes/v":
			io.WriteString(w, `{"id":"v","state":"ready"}`)
		default:
			t.Error("unexpected mutation", r.RequestURI)
		}
	})
	dst := filepath.Join(t.TempDir(), "backup")
	cli(t, 0, payload, "file", "put", "v", "a b", "-")
	cli(t, 0, "", "file", "get", "v", "a b", "--out", dst+".file")
	cli(t, 0, "", "volume", "export", "v", "--out", dst)
	if privateFile(t, dst) != payload || privateFile(t, dst+".file") != payload {
		t.Fatal("wrong binary contents")
	}
	cli(t, 0, "", "volume", "import", "recovered", dst)
	cli(t, 1, "", "file", "get", "v", "broken", "--out", dst+".broken")
	if _, err := os.Stat(dst + ".broken"); !errors.Is(err, os.ErrNotExist) {
		t.Error("partial download left behind")
	}
	_, errText := cli(t, 1, "", "volume", "delete", "v")
	contains(t, errText, "--confirm v")
	_, errText = cli(t, 1, "", "volume", "delete", "v", "--confirm", "v")
	contains(t, errText, "Stop it before deleting")
	cli(t, 1, "", "snapshot", "delete", "s", "--confirm", "v")
}

func TestHelpAndInvalidArguments(t *testing.T) {
	out, _ := cli(t, 0, "", "--help")
	contains(t, out, "--out", "job wait", "credential create", "operation by-key")
	for i, args := range [][]string{{"run"}, {"demo", "--key="}, {"login", "--token-file="}, {"run", "--detach", "--out", "x", "--", "pwd"}, {"volume", "stop"}, {"demo", "--volume", "v"}, {"credential", "create", "tablet", "--volume=", "--out", "x"}, {"credential", "create", "tablet"}, {"file", "get", "v", "path"}, {"unknown"}} {
		t.Run(fmt.Sprint(i), func(t *testing.T) { cli(t, 2, "", args...) })
	}
}

func TestUsageCheckpointStatus(t *testing.T) {
	service(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/v1/usage" {
			t.Error("unexpected request")
			w.WriteHeader(404)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"admissionPaused":true,"operator":{"checkpointPhase":"draining","lastCheckpointPoint":"2026-01-02T03:04:05Z","lastCheckpointFailed":true}}`)
	})
	out, _ := cli(t, 0, "", "usage")
	contains(t, out, "admission paused true", "Service checkpoint  draining", "Last verified service point  2026-01-02T03:04:05Z", "Last service checkpoint failed")
	machine, _ := cli(t, 0, "", "--json", "usage")
	contains(t, machine, `"checkpointPhase":"draining"`, `"lastCheckpointFailed":true`)
}

// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDeviceLoginAndApproval(t *testing.T) {
	const verifier = "memory-only-verifier"
	const token = "new-device-token"
	var approved atomic.Bool
	var polls atomic.Int32
	service(t, func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		switch r.Method + " " + r.RequestURI {
		case "POST /v1/pairing/approve":
			if auth != "Bearer test-admin" || r.Header.Get("Idempotency-Key") == "" {
				t.Error("approval is not an authenticated mutation")
			}
			body, _ := io.ReadAll(r.Body)
			if string(body) != `{"code":"FEED1234","name":"ide","ttlSeconds":3600,"volumeId":"project"}` {
				t.Error("wrong approval", string(body))
			}
			approved.Store(true)
			w.Header().Set("X-Operation-Id", "op")
			w.WriteHeader(201)
			io.WriteString(w, `{"id":"c","name":"ide","volumeId":"project"}`)
		case "POST /v1/pairing/start":
			if auth != "" {
				t.Error("unexpected bearer token")
			}
			w.WriteHeader(201)
			json.NewEncoder(w).Encode(map[string]any{"code": "FEED1234", "verifier": verifier, "expiresAt": time.Now().Add(time.Minute)})
		case "POST /v1/pairing/poll":
			if auth != "" {
				t.Error("unexpected bearer token")
			}
			if polls.Add(1) == 1 {
				w.WriteHeader(202)
				io.WriteString(w, `{"pending":true}`)
				return
			}
			if !approved.Load() {
				t.Error("missing approval")
			}
			json.NewEncoder(w).Encode(map[string]string{"token": token, "id": "c", "volumeId": "project"})
		case "GET /v1/info":
			if auth != "Bearer "+token {
				t.Error("device token not validated")
			}
			io.WriteString(w, `{"credentialId":"c","volumeId":"project"}`)
		default:
			t.Error(r.Method, r.RequestURI)
		}
	})
	out, stderr := cli(t, 0, "", "pair", "FEED1234", "ide", "--ttl", "1h", "--volume", "project", "--json")
	if !json.Valid([]byte(out)) || strings.Contains(out+stderr, token) {
		t.Fatal("invalid admin output")
	}
	contains(t, out, "project", "op")
	start := time.Now()
	out, stderr = cli(t, 0, "", "login", "--pair")
	if time.Since(start) < 4*time.Second || polls.Load() != 2 {
		t.Error("incorrect device polling interval")
	}
	contains(t, stderr, "sandbox pair FEED1234 NAME --ttl 1h")
	contains(t, out, "Logged in", "project")
	if strings.Contains(out+stderr, verifier) || strings.Contains(out+stderr, token) {
		t.Error("login printed secret")
	}
	path, err := loginPath()
	if err != nil {
		t.Fatal(err)
	}
	stored := privateFile(t, path)
	if strings.Contains(stored, verifier) || !strings.Contains(stored, token) {
		t.Error("invalid saved login")
	}
	t.Setenv("SANDBOX_TOKEN", "")
	cli(t, 0, "", "info")
}

func TestExpiredDeviceCodeDoesNotSaveLogin(t *testing.T) {
	service(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/pairing/start" {
			t.Error("polled expired challenge")
		}
		io.WriteString(w, `{"code":"A1234567","verifier":"temporary","expiresAt":"2000-01-01T00:00:00Z"}`)
	})
	t.Setenv("SANDBOX_TOKEN", "")
	_, stderr := cli(t, 1, "", "login")
	contains(t, stderr, "expired")
	if path, err := loginPath(); err != nil {
		t.Fatal(err)
	} else if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("wrote login for expired code")
	}
}

func TestShellInputAndResume(t *testing.T) {
	var mu sync.Mutex
	var input, keys []string
	service(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method + " " + r.RequestURI {
		case "GET /v1/info":
			io.WriteString(w, `{"features":["terminal"]}`)
		case "POST /v1/jobs/j/terminal":
			var data struct{ Input string }
			if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
				t.Error(err)
			}
			input = append(input, data.Input)
			keys = append(keys, r.Header.Get("Idempotency-Key"))
			w.Header().Set("X-Operation-Id", "sent")
			io.WriteString(w, `{"accepted":true}`)
		case "GET /v1/jobs/j/terminal?cursor=5":
			io.WriteString(w, `{"cursor":11,"data":"aGVsbG8K","truncated":true}`)
		case "GET /v1/jobs/j/terminal?cursor=11":
			if len(input) < 2 {
				io.WriteString(w, `{"cursor":11,"data":""}`)
				return
			}
			io.WriteString(w, `{"cursor":14,"data":"b2sK","closed":false}`)
		case "GET /v1/jobs/j/terminal?cursor=14":
			io.WriteString(w, `{"cursor":14,"data":"","closed":false}`)
		default:
			t.Error("unexpected request", r.Method, r.RequestURI)
		}
	})
	out, stderr := cli(t, 0, "echo ok\n", "shell", "j", "--cursor", "5")
	if out != "hello\nok\n" {
		t.Error("wrong shell bytes", out)
	}
	contains(t, stderr, "truncated", "--cursor 14")
	mu.Lock()
	defer mu.Unlock()
	if len(input) != 2 || input[0] != "" || input[1] != "echo ok\n" || keys[0] == "" || keys[1] == "" || keys[0] == keys[1] {
		t.Error("lines or keys incorrect", input, keys)
	}
}

func TestShellCancelDisconnectsOnly(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	service(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/info":
			io.WriteString(w, `{"features":["terminal"]}`)
		case "POST /v1/jobs/j/terminal":
			w.Header().Set("X-Operation-Id", "op")
			io.WriteString(w, `{"accepted":true}`)
		case "GET /v1/jobs/j/terminal":
			cancel()
		default:
			t.Error("unexpected action", r.RequestURI)
		}
	})
	in, w := io.Pipe()
	defer w.Close()
	var out bytes.Buffer
	a := app{in: in, out: io.Discard, errOut: &out}
	if code := a.execute(ctx, []string{"shell", "j"}); code != 0 {
		t.Fatal(fmt.Sprint(code), out.String())
	}
	contains(t, out.String(), "Resume with sandbox shell j --cursor 0")
}

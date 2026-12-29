// SPDX-License-Identifier: Apache-2.0

package sdk_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

func TestRequireHTTPSForCredentials(t *testing.T) {
	for _, root := range []string{"http://127.0.0.1", "http://127.3.2.1:4100", "http://localhost:7460", "http://[::1]", "https://sandbox.example"} {
		if _, err := sdk.New(root, token); err != nil {
			t.Error(root, err)
		}
	}
	for _, root := range []string{"http://192.0.2.1", "http://sandbox.example", "http://localhost.example", "http://[::]", "http://0.0.0.0", "http://127.0.0.1.example"} {
		if _, err := sdk.New(root, token); err == nil {
			t.Error("accepted plaintext credential", root)
		}
		c, err := sdk.New(root, "")
		if err != nil {
			t.Fatal("anonymous health should be allowed", err)
		}
		if _, err := c.StartPairing(t.Context()); err == nil || !strings.Contains(err.Error(), "HTTPS") {
			t.Error("allowed plaintext pairing", root, err)
		}
	}
}

func TestAnonymousPairing(t *testing.T) {
	var polls atomic.Int32
	const verifier = "device-verifier"
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Authorization") != "" || r.Header.Get("Idempotency-Key") != "" {
			t.Error("unexpected anonymous request headers")
		}
		switch r.RequestURI {
		case "/v1/pairing/start":
			if string(body) != "{}" {
				t.Error("wrong start request")
			}
			w.WriteHeader(201)
			json.NewEncoder(w).Encode(map[string]any{"code": "CAFEBABE", "verifier": verifier, "expiresAt": time.Now().Add(time.Minute)})
		case "/v1/pairing/poll":
			if string(body) != `{"verifier":"device-verifier"}` {
				t.Error("invalid poll request")
			}
			switch polls.Add(1) {
			case 1:
				w.WriteHeader(202)
				reply(w, `{"pending":true}`)
			case 2:
				reply(w, `{"id":"device","name":"ide","volumeId":"vol","token":"fresh-device-secret"}`)
			default:
				w.WriteHeader(410)
				reply(w, `{"error":{"code":"expired","message":"device-verifier"}}`)
			}
		default:
			t.Error("unexpected request", r.RequestURI)
		}
	}))
	defer s.Close()
	c, err := sdk.New(s.URL, token)
	if err != nil {
		t.Fatal(err)
	}
	p, err := c.StartPairing(t.Context())
	if err != nil || p.Code != "CAFEBABE" || p.ExpiresAt.IsZero() {
		t.Fatal(p, err)
	}
	data, _ := json.Marshal(p)
	if strings.Contains(fmt.Sprintf("%+v %#v %s", p, p, data), verifier) {
		t.Fatal("verifier exposed")
	}
	if got, err := c.PollPairing(t.Context(), p); err != nil || got != nil {
		t.Fatal("expected pending", got, err)
	}
	if got, err := c.PollPairing(t.Context(), p); err != nil || got.Token != "fresh-device-secret" || got.VolumeID != "vol" {
		t.Fatal(got, err)
	}
	_, err = c.PollPairing(t.Context(), p)
	var api *sdk.APIError
	if !errors.As(err, &api) || api.StatusCode != 410 || strings.Contains(err.Error(), verifier) {
		t.Fatal("unhandled expiration", err)
	}
	other, _ := sdk.New(s.URL+"/proxy", "")
	if _, err := other.PollPairing(t.Context(), p); err == nil {
		t.Error("allowed verifier to cross server boundary")
	}
}

func TestPairApproval(t *testing.T) {
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || r.RequestURI != "/v1/pairing/approve" || string(data) != `{"code":"DEADBEEF","name":"editor","ttlSeconds":3600,"volumeId":"vol"}` {
			t.Error("wrong approval", string(data))
		}
		w.Header().Set("X-Operation-Id", "paired")
		w.WriteHeader(201)
		reply(w, `{"id":"device","name":"editor","volumeId":"vol"}`)
	})
	req := sdk.CredentialRequest{Name: "editor", TTLSeconds: 3600, VolumeID: "vol"}
	if _, err := c.ApprovePairing(t.Context(), key, "bad", req); err == nil {
		t.Fatal("invalid code accepted")
	}
	r, err := c.ApprovePairing(t.Context(), key, "DEADBEEF", req)
	if err != nil || r.Value.ID != "device" || r.Value.VolumeID != "vol" || r.OperationID != "paired" {
		t.Fatal(r, err)
	}
}

func TestTerminal(t *testing.T) {
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.RequestURI {
		case "POST /v1/jobs/j/terminal":
			data, _ := io.ReadAll(r.Body)
			if string(data) != `{"input":"echo ok\n"}` {
				t.Error("input changed", string(data))
			}
			w.Header().Set("X-Operation-Id", "sent")
			reply(w, `{"accepted":true}`)
		case "GET /v1/jobs/j/terminal?cursor=13":
			reply(w, `{"cursor":16,"data":"b2sK","truncated":true,"closed":true}`)
		case "GET /v1/jobs/stopped/terminal?cursor=0":
			w.WriteHeader(409)
			reply(w, `{"error":{"code":"stopped","message":"job stopped"}}`)
		default:
			t.Error(r.Method, r.RequestURI)
		}
	})
	if _, err := c.SendTerminal(t.Context(), key, "j", strings.Repeat("é", 2049)); err == nil {
		t.Fatal("allowed more than 4096 bytes")
	}
	if _, err := c.ReadTerminal(t.Context(), "j", -1); err == nil {
		t.Fatal("negative cursor")
	}
	r, err := c.SendTerminal(t.Context(), key, "j", "echo ok\n")
	if err != nil || !r.Value.Accepted || r.OperationID != "sent" {
		t.Fatal(r, err)
	}
	data, err := c.ReadTerminal(t.Context(), "j", 13)
	if err != nil || string(data.Data) != "ok\n" || data.Cursor != 16 || !data.Truncated || !data.Closed {
		t.Fatal(data, err)
	}
	var api *sdk.APIError
	if _, err := c.ReadTerminal(t.Context(), "stopped", 0); !errors.As(err, &api) || api.StatusCode != 409 {
		t.Fatal(err)
	}
}

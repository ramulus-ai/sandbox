// SPDX-License-Identifier: Apache-2.0

package sdk_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ramulus-ai/sandbox/sdk"
)

func TestLostJobResponse(t *testing.T) {
	var calls atomic.Int32
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1, 3:
			data, err := io.ReadAll(r.Body)
			if err != nil || r.Method != "POST" || r.URL.Path != "/v1/jobs" || string(data) != `{"command":["echo","hello"]}` {
				t.Errorf("changed submission %s", data)
			}
			w.Header().Set("X-Operation-Id", "op")
			w.WriteHeader(http.StatusAccepted)
			if calls.Load() == 1 {
				reply(w, `{"id":`)
				return
			}
			reply(w, `{"id":"original","state":"running","operationId":"op"}`)
		case 2:
			if r.Method != "GET" || r.URL.Path != "/v1/operations/by-key/"+key {
				t.Error("missing operation lookup")
			}
			reply(w, `{"id":"op","resourceId":"original","state":"running"}`)
		default:
			t.Error("too many requests")
		}
	})
	result, err := c.StartJob(t.Context(), key, sdk.JobRequest{Command: []string{"echo", "hello"}})
	if err != nil || result.Value.ID != "original" || result.OperationID != "op" || calls.Load() != 3 {
		t.Fatal(result, err)
	}
}

func TestReplayAfterUnrecordedGatewayFailure(t *testing.T) {
	var puts atomic.Int32
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			http.NotFound(w, r)
			return
		}
		data, _ := io.ReadAll(r.Body)
		if r.Method != "PUT" || string(data) != raw {
			t.Error("binary replay mismatch")
		}
		if puts.Add(1) == 1 {
			w.WriteHeader(502)
			return
		}
		w.Header().Set("X-Operation-Id", "op")
		reply(w, `{"path":"test","size":7}`)
	})
	result, err := c.UploadFile(t.Context(), key, "v", "test", strings.NewReader(raw))
	if err != nil || result.Value.Size != int64(len(raw)) || puts.Load() != 2 {
		t.Fatal(result, err)
	}
}

func TestAmbiguousImportKeepsReceiptAndDoesNotReplayStream(t *testing.T) {
	var imports atomic.Int32
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			reply(w, `{"id":"op","state":"succeeded","resourceId":"restored"}`)
			return
		}
		imports.Add(1)
		io.Copy(io.Discard, r.Body)
		w.WriteHeader(504)
	})
	result, err := c.ImportVolume(t.Context(), key, "backup", strings.NewReader(raw))
	var unknown *sdk.UnknownOutcomeError
	if !errors.As(err, &unknown) || unknown.Key != key || unknown.OperationID != "op" || result.OperationID != "op" || imports.Load() != 1 {
		t.Fatal(result, err)
	}
}

func TestConflictsAndRevocationsStopImmediately(t *testing.T) {
	for _, status := range []int{401, 403, 409, 422} {
		var calls atomic.Int32
		c := server(t, func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			w.WriteHeader(status)
			reply(w, `{"error":{"code":"denied","message":"do not log fake-device-token"},"operationId":"original"}`)
		})
		r, err := c.CreateVolume(t.Context(), key, "changed")
		var api *sdk.APIError
		if !errors.As(err, &api) || strings.Contains(err.Error(), token) || api.Code != "denied" || api.StatusCode != status || api.OperationID != "original" || r.OperationID != "original" || calls.Load() != 1 {
			t.Fatal(status, err)
		}
	}
}

func TestOneTimeCredentialReplay(t *testing.T) {
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Operation-Id", "first")
		reply(w, `{"id":"device","revoked":false}`)
	})
	r, err := c.CreateCredential(t.Context(), key, sdk.CredentialRequest{Name: "device", TTLSeconds: 120})
	if !errors.Is(err, sdk.ErrTokenUnavailable) || r.Value.Token != "" || r.Value.ID != "device" || r.OperationID != "first" {
		t.Fatal(r, err)
	}
}

func TestReconnectAndTerminalStates(t *testing.T) {
	var calls atomic.Int32
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/v1/jobs/original" {
			t.Error("reconnect must only GET the existing job")
		}
		switch calls.Add(1) {
		case 1:
			reply(w, `{"id":"original","state":"running"}`)
		case 2:
			w.WriteHeader(503)
		case 3:
			reply(w, `{"id":"original","state":"succeeded","cleanup":true,"stdout":"done"}`)
		default:
			t.Error("polled after completion")
		}
	})
	j, err := c.WaitJob(t.Context(), "original")
	if err != nil || j.Stdout != "done" || !j.Cleanup || calls.Load() != 3 {
		t.Fatal(j, err)
	}
	for _, state := range []string{"canceled", "failed", "timed_out", "interrupted", "recovery"} {
		c := server(t, func(w http.ResponseWriter, r *http.Request) {
			reply(w, `{"id":"j","state":"`+state+`"}`)
		})
		if j, err := c.WaitJob(t.Context(), "j"); err != nil || j.State != state {
			t.Fatal(j, err)
		}
	}
}

func TestWaitCancellationLeavesServerJobAlone(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("unexpected mutation on local cancellation")
		}
		cancel()
	})
	j, err := c.WaitJob(ctx, "j")
	if j.ID != "j" || !errors.Is(err, context.Canceled) {
		t.Fatal(j, err)
	}
}

func TestOnlyDeleteStoppedVolumes(t *testing.T) {
	for _, state := range []string{"busy", "ready", "recovery"} {
		c := server(t, func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" {
				t.Error("attempted to delete active volume")
			}
			reply(w, `{"id":"v","state":"`+state+`"}`)
		})
		if _, err := c.DeleteVolume(t.Context(), key, "v", "v"); err == nil {
			t.Error("allowed deletion", state)
		}
	}
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/volumes/v":
			http.NotFound(w, r)
		case "/v1/operations/by-key/" + key:
			reply(w, `{"id":"deleted","state":"succeeded","resourceId":"v"}`)
		case "/v1/volumes/v/delete":
			w.Header().Set("X-Operation-Id", "deleted")
			reply(w, `{"id":"v","deleted":true}`)
		default:
			t.Error(r.RequestURI)
		}
	})
	r, err := c.DeleteVolume(t.Context(), key, "v", "v")
	if err != nil || !r.Value.Deleted || r.OperationID != "deleted" {
		t.Fatal(r, err)
	}
}

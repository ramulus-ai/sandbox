// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type probeEngine struct {
	*testEngine
	probe func(context.Context, string) error
}

func (e probeEngine) CheckImage(ctx context.Context, image string) error {
	return e.probe(ctx, image)
}

func TestRunnerProbeRecovery(t *testing.T) {
	for _, tc := range []struct {
		name  string
		calls int
		ready bool
	}{
		{"cold engine", 2, true},
		{"still stalled", 2, false},
		{"invalid image", 1, false},
		{"shutdown", 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				calls := 0
				s := &Server{ctx: ctx, cfg: Defaults()}
				s.backend = probeEngine{new(testEngine), func(c context.Context, image string) error {
					calls++
					if image != s.cfg.Image || c.Err() != nil {
						t.Fatal("missing image or reused canceled probe")
					}
					switch tc.name {
					case "cold engine":
						if calls == 2 {
							return nil
						}
					case "invalid image":
						return errors.New("incompatible image")
					case "shutdown":
						cancel()
					}
					<-c.Done()
					return c.Err()
				}}
				start := time.Now()
				if got := s.ready(); got != tc.ready || calls != tc.calls || time.Since(start) > 6*time.Second {
					t.Fatalf("ready=%t checks=%d elapsed=%s", got, calls, time.Since(start))
				}
			})
		})
	}
}

type pausedEngine struct {
	*testEngine
	entered chan struct{}
	resume  chan struct{}
}

func (e *pausedEngine) Check(ctx context.Context) error {
	close(e.entered)
	select {
	case <-e.resume:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestRevokeDuringRunnerProbe(t *testing.T) {
	e := &pausedEngine{new(testEngine), make(chan struct{}), make(chan struct{})}
	f := setup(t, config(t), e.testEngine)
	f.backend = e
	c := f.post("credentials", "new-tablet", `{"name":"tablet","ttlSeconds":600}`, 201)
	client := *f
	client.token = field(c, "token")
	done := make(chan struct{})
	go func() {
		defer close(done)
		client.post("jobs", "device-run", `{"command":["run"]}`, 401)
	}()
	select {
	case <-e.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("probe did not start")
	}
	revoked := make(chan struct{})
	go func() {
		defer close(revoked)
		f.post("credentials/"+field(c, "id")+"/revoke", "revoke-now", "{}", 200)
	}()
	select {
	case <-revoked:
	case <-time.After(time.Second):
		t.Error("revocation blocked on Docker")
	}
	close(e.resume)
	<-done
	<-revoked
	if e.runs.Load() != 0 {
		t.Fatal("admitted after revocation")
	}
}

func TestDeviceHeadChecksAuthorityWithoutProbing(t *testing.T) {
	f := setup(t, config(t), new(testEngine))
	c := f.post("credentials", "head-device", `{"name":"tablet","ttlSeconds":600}`, 201)
	client := *f
	client.token = field(c, "token")
	if !strings.Contains(client.get("info", 200), "device-check") {
		t.Fatal("no device check capability")
	}
	e := &pausedEngine{new(testEngine), make(chan struct{}), make(chan struct{})}
	close(e.resume)
	f.backend = e
	if client.request("HEAD", "info", "", "", 200) != "" {
		t.Fatal("HEAD returned content")
	}
	select {
	case <-e.entered:
		t.Fatal("HEAD probed the runner")
	default:
	}
	f.post("credentials/"+field(c, "id")+"/revoke", "revoke-head", "{}", 200)
	if client.request("HEAD", "info", "", "", 401) != "" {
		t.Fatal("HEAD returned denial content")
	}
}

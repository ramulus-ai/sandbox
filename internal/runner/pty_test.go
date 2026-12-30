// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Exercise net/http's real bidirectional 101 handling on a private Unix
// socket. This fixture never accesses a system Docker service.
func engineFixture(t *testing.T, handler http.HandlerFunc) *client {
	t.Helper()
	path := filepath.Join(t.TempDir(), "d")
	if len(path) > 100 {
		cwd, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		path, err = filepath.Rel(cwd, path)
		if err != nil {
			t.Fatal(err)
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: time.Second}
	go server.Serve(l)
	t.Cleanup(func() { server.Close() })
	return &client{host: "unix://" + path}
}

func TestDockerPTY(t *testing.T) {
	execID := strings.Repeat("b", 64)
	ended := make(chan struct{})
	c := engineFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("unexpected method or credentials")
		}
		switch r.URL.Path {
		case "/v1.44/containers/" + testCID + "/exec":
			var cfg struct {
				User, WorkingDir                                         string
				Tty, AttachStdin, AttachStdout, AttachStderr, Privileged bool
				ConsoleSize                                              [2]int
				Cmd, Env                                                 []string
			}
			if json.NewDecoder(r.Body).Decode(&cfg) != nil || cfg.User != user() || cfg.WorkingDir != workdir ||
				!cfg.Tty || !cfg.AttachStdin || !cfg.AttachStdout || !cfg.AttachStderr || cfg.Privileged ||
				cfg.ConsoleSize != [2]int{24, 80} || len(cfg.Cmd) != 3 || cfg.Cmd[0] != "/bin/sh" ||
				!slices.Contains(cfg.Env, "TERM=xterm-256color") {
				t.Error("invalid guest exec configuration")
			}
			w.WriteHeader(201)
			fmt.Fprintf(w, `{"Id":%q}`, execID)
		case "/v1.44/exec/" + execID + "/start":
			defer close(ended)
			var cfg struct{ Tty, Detach bool }
			if json.NewDecoder(r.Body).Decode(&cfg) != nil || !cfg.Tty || cfg.Detach || r.Header.Get("Upgrade") != "tcp" {
				t.Error("expected attached TTY")
			}
			conn, rw, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(5 * time.Second))
			io.WriteString(conn, "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nsandbox-pty-v1$ ")
			io.Copy(conn, rw.Reader)
		case "/v1.44/exec/" + execID + "/resize":
			if r.URL.RawQuery != "h=32&w=100" {
				t.Error("incorrect window dimensions")
			}
			w.WriteHeader(200)
		default:
			t.Error("unexpected engine path")
			w.WriteHeader(400)
		}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	term, err := c.startPTY(ctx, testCID, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	cancel() // the setup deadline must not close the upgraded socket
	defer term.Close()
	want := "真实\r\x03\x00"
	if _, err := io.WriteString(term, want); err != nil {
		t.Fatal(err)
	}
	out := make([]byte, len(want)+2)
	if _, err := io.ReadFull(term, out); err != nil || string(out) != "$ "+want {
		t.Fatalf("raw TTY round trip failed: %v", err)
	}
	if err := term.Resize(t.Context(), 100, 32); err != nil {
		t.Fatal(err)
	}
	if err := term.Resize(t.Context(), 501, 24); err == nil {
		t.Error("accepted invalid resize")
	}
	term.Close()
	select {
	case <-ended:
	case <-time.After(time.Second):
		t.Fatal("upgraded connection left open")
	}
}

func TestPTYRefusesForeignOrExitedContainer(t *testing.T) {
	f := newFixture(t)
	if _, err := f.d.OpenPTY(t.Context(), "bad", 80, 24); err == nil {
		t.Fatal("accepted invalid job id")
	}
	if _, err := f.d.OpenPTY(t.Context(), testID, 0, 24); err == nil {
		t.Fatal("accepted empty width")
	}
	f.notCalled("context")
	f.replace("listing", "running", "exited")
	if _, err := f.d.OpenPTY(t.Context(), testID, 80, 24); err == nil || !strings.Contains(err.Error(), "not running") {
		t.Fatalf("entered stopped job: %v", err)
	}
	f.replace("listing", "|"+testID+"|", "|foreign|")
	if _, err := f.d.OpenPTY(t.Context(), testID, 80, 24); err == nil || !strings.Contains(err.Error(), "unmanaged") {
		t.Fatalf("entered foreign container: %v", err)
	}
}

func TestPTYRefusesBadExecResponse(t *testing.T) {
	for _, mode := range []string{"id", "redirect", "multiplexed", "diagnostic", "stall"} {
		t.Run(mode, func(t *testing.T) {
			c := engineFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/exec") {
					if mode == "redirect" {
						http.Redirect(w, r, "/other", 307)
						return
					}
					w.WriteHeader(201)
					if mode == "id" {
						io.WriteString(w, `{"Id":"../bad"}`)
						return
					}
					fmt.Fprintf(w, `{"Id":%q}`, testCID)
					return
				}
				if !strings.HasSuffix(r.URL.Path, "/start") {
					t.Error("followed redirect")
					return
				}
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				conn.SetDeadline(time.Now().Add(time.Second))
				media := "application/vnd.docker.raw-stream"
				if mode == "multiplexed" {
					media = "application/vnd.docker.multiplexed-stream"
				}
				fmt.Fprintf(conn, "HTTP/1.1 101 UPGRADED\r\nContent-Type: %s\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n", media)
				if mode == "stall" {
					io.Copy(io.Discard, conn)
					return
				}
				io.WriteString(conn, "daemon-private-error")
			})
			ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
			defer cancel()
			conn, err := c.startPTY(ctx, testCID, 80, 24)
			if conn != nil || err == nil || strings.Contains(err.Error(), "private-error") {
				t.Fatal("unexpected guest access or daemon details")
			}
		})
	}
}

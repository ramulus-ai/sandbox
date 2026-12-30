// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"crypto/x509"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

const inputContent = "fixed test input\n"

// A syntactically public pin is needed to exercise the allowlist. All calls
// use the fixture's private TLS listener, never the address in the catalog.
const testMirror = "93.184.216.34"

func approvedInput() *templateFetch {
	return &templateFetch{Host: "example.com", IPv4: testMirror, Path: "/public/fixture.txt",
		SHA256: hash([]byte(inputContent)), Bytes: int64(len(inputContent)), ExpiresAt: now().Add(time.Hour)}
}

func testOrigin(t *testing.T, reply http.HandlerFunc) inputOrigin {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "example.com" || r.TLS.ServerName != "example.com" || r.Method != "GET" ||
			r.RequestURI != "/public/fixture.txt" || r.Header.Get("Authorization") != "" ||
			r.Header.Get("Cookie") != "" || r.Header.Get("Accept-Encoding") != "" || r.ContentLength != 0 {
			t.Error("request escaped the mirror policy")
		}
		reply(w, r)
	}))
	t.Cleanup(srv.Close)
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	return inputOrigin{roots: roots, dial: func(ctx context.Context, network, addr string) (net.Conn, error) {
		if network != "tcp4" || addr != testMirror+":443" {
			t.Error("did not pin TCP target")
			return nil, errTemplateInput
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp4", srv.Listener.Addr().String())
	}}
}

func TestTemplateFetchPolicy(t *testing.T) {
	for _, ip := range []string{"", "0.0.0.1", "127.0.0.1", "10.0.0.1", "192.168.0.1", "172.16.0.1",
		"169.254.169.254", "100.100.100.200", "168.63.129.16", "192.0.2.1", "198.19.2.1", "203.0.113.1",
		"224.0.0.1", "255.255.255.255", "localhost", "[::1]", "::ffff:127.0.0.1", "0177.0.0.1", "1.2.3.4:443"} {
		if publicMirror(ip) {
			t.Errorf("accepted %s", ip)
		}
	}
	for _, val := range []string{"localhost", "example.com:443", "a.local", "a.internal", "admin@example.com",
		"example.com\n", "127.0.0.1", "a..example.com", "a.example.com/other"} {
		f := approvedInput()
		f.Host = val
		if f.valid() {
			t.Errorf("allowed host %q", val)
		}
	}
	for _, val := range []string{"", "/", "//host", "/a/../b", "/%2e", "/a?x", "/f#x", "/x\r\nA"} {
		f := approvedInput()
		f.Path = val
		if f.valid() {
			t.Errorf("allowed path %q", val)
		}
	}
	cfg, a, e := provisionTemplate(t)
	a.Fetch = approvedInput()
	saveCatalog(t, cfg, a)
	f := setup(t, cfg, e)
	if strings.Contains(f.get("info", 200), "template-fetch") {
		t.Fatal("fetch enabled by default")
	}
	f.get("templates", 404)
	f.post("template-runs", "t-disabled", inputBody(a), 404)
	f.Close()
	cfg.TemplateFetchIP = "127.0.0.1"
	if CheckTemplates(t.Context(), cfg, e) == nil {
		t.Fatal("allowed a local destination")
	}
	cfg.TemplateFetchIP = testMirror
	a.Fetch.Path = "/moved"
	saveCatalog(t, cfg, a)
	if s, err := Open(cfg, e); err == nil {
		s.Close()
		t.Fatal("accepted a change under the same version")
	}
	a.Version = "2"
	a.Fetch.Bytes = 4<<20 + 1
	saveCatalog(t, cfg, a)
	if CheckTemplates(t.Context(), cfg, e) == nil {
		t.Fatal("allowed oversized transfer")
	}
}

func TestTemplateFetchRejectsBadOrigin(t *testing.T) {
	for _, kind := range []string{"redirect", "changed", "short", "long", "encoding", "untrusted", "wrong-host"} {
		t.Run(kind, func(t *testing.T) {
			var n atomic.Int32
			origin := testOrigin(t, func(w http.ResponseWriter, r *http.Request) {
				n.Add(1)
				switch kind {
				case "redirect":
					http.Redirect(w, r, "https://example.com/public/fixture.txt", 302)
				case "changed":
					fmt.Fprint(w, strings.ToUpper(inputContent))
				case "short":
					fmt.Fprint(w, inputContent[:3])
				case "long":
					fmt.Fprint(w, inputContent+"x")
				case "encoding":
					w.Header().Set("Content-Encoding", "gzip")
					fmt.Fprint(w, inputContent)
				default:
					fmt.Fprint(w, inputContent)
				}
			})
			f := approvedInput()
			if kind == "untrusted" {
				origin.roots = x509.NewCertPool()
			}
			if kind == "wrong-host" {
				f.Host = "mirror.example.net"
			}
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			if data, err := origin.get(ctx, *f); err == nil || data != nil || n.Load() > 1 {
				t.Fatal("unsafe download")
			}
		})
	}
}

type testInputBackend struct {
	*managedEngine
	t *testing.T
}

func (e testInputBackend) RunTemplate(ctx context.Context, s runner.Spec, p runner.Template, out string) (runner.Result, error) {
	file := filepath.Join(out, ".sandbox-input")
	data, err := os.ReadFile(file)
	if err != nil || string(data) != inputContent || s.Network != "none" {
		e.t.Error("missing verified input or incorrect guest isolation")
	}
	if err = os.Remove(file); err != nil {
		return runner.Result{}, err
	}
	return e.managedEngine.RunTemplate(ctx, s, p, out)
}
func inputBody(a approval) string {
	return strings.TrimSuffix(templateBody(a.VolumeIDs[0]), "}") + fmt.Sprintf(`,"inputSHA256":%q}`, a.Fetch.SHA256)
}

func TestTemplateFetchOnce(t *testing.T) {
	cfg, a, e := provisionTemplate(t)
	a.Fetch = approvedInput()
	cfg.TemplateFetchIP = testMirror
	saveCatalog(t, cfg, a)
	var calls atomic.Int32
	origin := testOrigin(t, func(w http.ResponseWriter, _ *http.Request) { calls.Add(1); fmt.Fprint(w, inputContent) })
	f := setup(t, cfg, testInputBackend{e, t})
	f.origin = origin
	if !strings.Contains(f.get("info", 200), "template-fetch") {
		t.Fatal("missing capability")
	}
	list := f.get("templates", 200)
	if !strings.Contains(list, a.Fetch.SHA256) || strings.Contains(list, a.Fetch.Host) || strings.Contains(list, testMirror) {
		t.Fatal("wrong public approval")
	}
	body := inputBody(a)
	f.post("template-runs", "t-nodigest", templateBody(a.VolumeIDs[0]), 400)
	f.post("template-runs", "t-wrong", strings.Replace(body, a.Fetch.SHA256, strings.Repeat("0", 64), 1), 400)
	f.post("template-runs", "t-url", strings.TrimSuffix(body, "}")+`,"url":"https://example.com"}`, 400)
	got := f.post("template-runs", "t-started", body, 202)
	if field(got, "inputSHA256") != a.Fetch.SHA256 || field(got, "network") != "none" {
		t.Fatal("wrong accepted input")
	}
	f.wait(field(got, "id"), "succeeded")
	if f.post("template-runs", "t-started", body, 202) != got || calls.Load() != 1 || e.managed.Load() != 1 {
		t.Fatal("fetch replayed")
	}
	if strings.Contains(f.get("volumes/"+a.VolumeIDs[0]+"/files", 200), "sandbox-input") {
		t.Fatal("input persisted")
	}
	if err := os.Remove(cfg.TemplatesFile); err != nil {
		t.Fatal(err)
	}
	f.post("template-runs", "t-removed", body, 503)
	if calls.Load() != 1 {
		t.Fatal("dial after withdrawal")
	}
}

func TestTemplateFetchInterrupted(t *testing.T) {
	for _, kind := range []string{"withdraw", "revoke", "cancel", "expiry", "timeout"} {
		t.Run(kind, func(t *testing.T) {
			cfg, a, e := provisionTemplate(t)
			cfg.TemplateFetchIP = testMirror
			a.Fetch = approvedInput()
			if kind == "expiry" {
				a.Fetch.ExpiresAt = now().Add(1800 * time.Millisecond)
			}
			saveCatalog(t, cfg, a)
			started, closed := make(chan struct{}), make(chan struct{})
			origin := testOrigin(t, func(w http.ResponseWriter, r *http.Request) {
				close(started)
				w.Header().Set("Content-Length", fmt.Sprint(len(inputContent)))
				w.WriteHeader(200)
				w.(http.Flusher).Flush()
				select {
				case <-r.Context().Done():
					close(closed)
				case <-time.After(6 * time.Second):
					t.Error("connection survived revoked grant")
				}
			})
			f := setup(t, cfg, e)
			f.origin = origin
			cred := f.post("credentials", "input-device", fmt.Sprintf(`{"volumeId":%q,"ttlSeconds":600,"name":"device"}`, a.VolumeIDs[0]), 201)
			dev := *f
			dev.token = field(cred, "token")
			body := inputBody(a)
			if kind == "timeout" {
				body = strings.TrimSuffix(body, "}") + `,"timeoutSeconds":1}`
			}
			job := field(dev.post("template-runs", "input-grant", body, 202), "id")
			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatal("no request")
			}
			state := "failed"
			switch kind {
			case "withdraw":
				a.VolumeIDs = []string{"vol_" + strings.Repeat("c", 32)}
				saveCatalog(t, cfg, a)
			case "revoke":
				f.post("credentials/"+field(cred, "id")+"/revoke", "revoke-input", "{}", 200)
			case "cancel":
				f.post("jobs/"+job+"/cancel", "cancel-input", "{}", 200)
				state = "canceled"
			case "timeout":
				state = "timed_out"
			}
			select {
			case <-closed:
			case <-time.After(4 * time.Second):
				t.Fatal("connection remained open")
			}
			got := f.wait(job, state)
			if state == "failed" && field(got, "error") != "input_unavailable" || !strings.Contains(got, `"cleanup":true`) ||
				e.managed.Load() != 0 || e.runs.Load() != 0 {
				t.Fatal("unexpected task or cleanup")
			}
		})
	}
}

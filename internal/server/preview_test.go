// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type previewEngine struct {
	*testEngine
	calls atomic.Int32
	block chan struct{}
}

func (e *previewEngine) Preview(ctx context.Context, job string, port int) (string, []byte, error) {
	if !jobID.MatchString(job) || port != 3000 {
		return "", nil, fmt.Errorf("unexpected target")
	}
	e.calls.Add(1)
	if e.block != nil {
		close(e.block)
		<-ctx.Done()
	}
	return "text/html", []byte("<p>guest</p>"), nil
}

func TestPreviewPolicy(t *testing.T) {
	e := &previewEngine{testEngine: new(testEngine)}
	for _, input := range []struct{ address, ports string }{
		{"", "3000"}, {"0.0.0.0:8080", "3000"}, {"127.0.0.1:8000", "3000"}, {"127.0.0.2:0", "3000"},
		{"127.0.0.2:8080", "3000,3000"}, {"127.0.0.2:8080", "foo"}, {"127.0.0.2:8080", "80"},
		{"127.0.0.2:8080", "65536"}, {"127.0.0.2:8080", ""},
	} {
		cfg := config(t)
		cfg.PreviewListen = input.address
		if err := cfg.SetPreviewPorts(input.ports); err == nil && cfg.validatePreview(e) == nil {
			t.Errorf("bad preview config accepted: %+v", input)
		}
	}
	f := newChannels(t, config(t), e)
	if strings.Contains(f.get("info", 200), "preview") {
		t.Fatal("preview enabled by default")
	}
	f.call(f.token, "jobs/disabled/previews", "disabled-1", `{"port":3000}`, 405)
}

const previewAddress = "127.0.0.2:7461"

func withPreview(t *testing.T, e *previewEngine) *channelFixture {
	cfg := config(t)
	cfg.PreviewListen = previewAddress
	if err := cfg.SetPreviewPorts("3000,8080"); err != nil {
		t.Fatal(err)
	}
	return newChannels(t, cfg, e)
}

func view(handler http.Handler, method, url, origin, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, url, strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}

func TestPreviewLimitedToGuest(t *testing.T) {
	e := &previewEngine{testEngine: new(testEngine)}
	f := withPreview(t, e)
	info := f.get("info", 200)
	if !strings.Contains(info, `"preview"`) || !strings.Contains(info, `"previewPorts":[3000,8080]`) || strings.Contains(info, `"pty"`) || !strings.Contains(info, `"network":"none"`) {
		t.Fatal("incorrect independent feature flags")
	}
	job := field(f.post("jobs", "preview01", `{"command":["hold"]}`, 202), "id")
	path := "jobs/" + job + "/previews"
	const request = `{"port":3000}`
	f.call(f.token, path, "port-none", `{"port":8000}`, 403)
	f.call(f.token, path, "bad-input", `{"port":3000,"host":"example.org"}`, 400)
	other := f.post("credentials", "other-dev", `{"name":"other","ttlSeconds":600}`, 201)
	f.call(field(other, "token"), path, "other-job", request, 404)
	result := f.call(f.token, path, "grant-one", request, 201)
	url, token, key := field(result, "url"), field(result, "ticket"), field(result, "previewId")
	if url != "http://"+previewAddress+"/"+key || len(token) != 64 || strings.Contains(url, token) {
		t.Fatal("bad preview address or ticket")
	}
	if replay := f.call(f.token, path, "grant-one", request, 409); strings.Contains(replay, token) {
		t.Fatal("preview secret replay")
	}
	f.call(f.token, path, "grant-two", request, 409)
	state, err := os.ReadFile(filepath.Join(f.cfg.DataDir, "state.json"))
	if err != nil || strings.Contains(string(state), token) {
		t.Fatal("preview token in durable state")
	}
	h := f.PreviewHandler()
	const origin = "http://" + previewAddress
	popup := view(h, "GET", url, "", "")
	if popup.Code != 200 || !strings.Contains(popup.Body.String(), "sandbox-preview-ready") ||
		!strings.Contains(popup.Body.String(), f.server.URL) || strings.Contains(popup.Body.String(), token) ||
		!strings.Contains(popup.Header().Get("Content-Security-Policy"), "script-src 'nonce-") {
		t.Fatal("unexpected bootstrap")
	}
	for _, bad := range []string{url + "?ticket=bad", f.server.URL + "/" + key, origin + "/v1/info", origin + "/", origin + "/source.tar.gz"} {
		if view(h, "GET", bad, "", "").Code != 404 {
			t.Error("preview listener exposed foreign route")
		}
	}
	for _, hdr := range []string{"Authorization", "Upgrade"} {
		req := httptest.NewRequest("GET", url, nil)
		req.Header.Set(hdr, "unsupported")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != 404 {
			t.Errorf("accepted %s", hdr)
		}
	}
	body := "ticket=" + token
	if view(h, "POST", url, f.server.URL, body).Code != 403 ||
		view(h, "POST", url, "", body).Code != 403 ||
		view(h, "POST", url, origin, "ticket=wrong").Code != 404 || e.calls.Load() != 0 {
		t.Fatal("unauthorized guest access")
	}
	w := view(h, "POST", url, origin, body)
	if w.Code != 200 || w.Body.String() != "<p>guest</p>" || w.Header().Get("Cross-Origin-Opener-Policy") != "same-origin" ||
		w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Set-Cookie") != "" ||
		!strings.Contains(w.Header().Get("Content-Security-Policy"), "sandbox; default-src 'none'") {
		t.Fatal("unisolated preview response")
	}
	if view(h, "POST", url, origin, body).Code != 404 || e.calls.Load() != 1 {
		t.Fatal("reused preview ticket")
	}
}

func TestPreviewRevokeInFlight(t *testing.T) {
	for _, mode := range []string{"explicit", "credential", "job", "lifetime"} {
		t.Run(mode, func(t *testing.T) {
			e := &previewEngine{testEngine: new(testEngine), block: make(chan struct{})}
			f := withPreview(t, e)
			credential := f.post("credentials", "preview-user", `{"name":"user","ttlSeconds":60}`, 201)
			token := field(credential, "token")
			job := field(f.call(token, "jobs", "preview01", `{"command":["hold"]}`, 202), "id")
			path := "jobs/" + job + "/previews"
			if mode == "lifetime" {
				f.mu.Lock()
				f.db.Credentials[field(credential, "id")].ExpiresAt = now().Add(time.Second)
				f.mu.Unlock()
			}
			out := f.call(token, path, "grant-test", `{"port":3000}`, 201)
			h := f.PreviewHandler()
			finished := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				finished <- view(h, "POST", field(out, "url"), "http://"+previewAddress, "ticket="+field(out, "ticket"))
			}()
			select {
			case <-e.block:
			case <-time.After(2 * time.Second):
				t.Fatal("guest fetch never started")
			}
			switch mode {
			case "explicit":
				f.call(token, path+"/revoke", "revoke-preview", fmt.Sprintf(`{"previewId":%q}`, field(out, "previewId")), 200)
			case "credential":
				f.post("credentials/"+field(credential, "id")+"/revoke", "revoke-user", "{}", 200)
			case "job":
				f.post("jobs/"+job+"/cancel", "cancel-job", "{}", 200)
			}
			select {
			case w := <-finished:
				if w.Code != 404 || strings.Contains(w.Body.String(), "<p>guest") {
					t.Fatal("guest response leaked after authorization ended")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("active preview not canceled")
			}
		})
	}
}

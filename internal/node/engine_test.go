// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync/atomic"
	"testing"
)

// A translated worker and its image can agree even though the local Docker
// daemon cannot start that image without returning a platform warning.
func TestEngineArchitectureStopsAdmission(t *testing.T) {
	arch, other := "aarch64", "x86_64"
	if runtime.GOARCH == "amd64" {
		arch, other = other, arch
	}
	var host atomic.Value
	host.Store(other)
	f := newFixture(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /v1.44/info":
			fmt.Fprintf(w, `{"ID":"engine","OSType":"linux","CgroupVersion":"2","Architecture":%q,
                "SecurityOptions":["name=seccomp,profile=builtin"],"CpuCfsQuota":true,
                "CpuCfsPeriod":true,"MemoryLimit":true,"SwapLimit":true,"PidsLimit":true,
                "NCPU":4,"MemTotal":4294967296}`, host.Load().(string))
		case "GET /v1.44/images/" + testImage + "/json":
			json.NewEncoder(w).Encode(map[string]any{"Id": testImage, "Os": "linux", "Architecture": runtime.GOARCH, "Config": struct{}{}})
		case "GET /v1.44/containers/json":
			io.WriteString(w, "[]")
		default:
			t.Error("unexpected Docker operation", r.Method, r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	d := &engine{tr: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}}}
	defer d.tr.CloseIdleConnections()
	a := f.agent(t, d)
	if err := a.heartbeat(t.Context()); err != errArchitecture || f.count("heartbeat") != 0 {
		t.Fatal("worker advertised capacity on a different host architecture")
	}
	host.Store(arch)
	if err := a.heartbeat(t.Context()); err != nil || f.count("heartbeat") != 1 {
		t.Fatal("native Docker architecture rejected", err)
	}
	// A host change after a successful heartbeat must be caught before starting.
	host.Store(other)
	if err := a.poll(t.Context()); err != errArchitecture || f.count("claim") != 1 || f.count("abandon") != 1 || f.count("authorizeStart") != 0 || a.journal.pending != nil {
		t.Fatal("stale capacity did not return the unstarted offer")
	}
}

func TestCheckEngineArchitecture(t *testing.T) {
	for _, tc := range []struct{ host, target string }{
		{"aarch64", "arm64"}, {"arm64", "arm64"}, {"amd64", "amd64"}, {"x86_64", "amd64"},
		{"", ""}, {"armv7l", ""}, {"linux/amd64", ""}, {"arm64/v8", ""}, {"unknown", ""},
	} {
		if ok := CheckEngineArchitecture(tc.host) == nil; ok != (tc.target == runtime.GOARCH) {
			t.Errorf("host %q on %s accepted=%t", tc.host, runtime.GOARCH, ok)
		}
	}
}

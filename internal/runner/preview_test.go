// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"slices"
	"strings"
	"testing"
)

func TestDockerPreview(t *testing.T) {
	f := newFixture(t)
	f.replace("docker", "  cat\n  printf diagnostic >&2", "  cat > guest-request\n  cat guest-response")
	f.put("guest-response", "HTTP/1.0 200 OK\r\nContent-Type: text/html; charset=UTF-8\r\nSet-Cookie: ignored=x\r\n\r\n<p>猫</p>")
	for _, port := range []int{0, 80, 65536} {
		if _, _, err := f.d.Preview(context.Background(), testID, port); err == nil {
			t.Fatal("invalid port")
		}
	}
	f.notCalled("context")
	media, data, err := f.d.Preview(t.Context(), testID, 3000)
	if err != nil || media != "text/html" || string(data) != "<p>猫</p>" {
		t.Fatalf("preview: %v", err)
	}
	want := []string{"container", "exec", "--interactive", "--user", user(), "--workdir", workdir, "--", testCID,
		"/bin/busybox", "timeout", "-s", "KILL", "5", "/bin/busybox", "nc", "-w", "5", "127.0.0.1", "3000"}
	if !slices.Equal(f.args("exec"), want) || f.read("guest-request") != "GET / HTTP/1.0\r\nHost: 127.0.0.1:3000\r\nConnection: close\r\n\r\n" {
		t.Fatal("unexpected guest target or request")
	}
	f.notCalled("create", "start", "rm")
}

func TestPreviewFiltersGuestResponse(t *testing.T) {
	for name, raw := range map[string]string{
		"redirect":     "HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Type: text/html\r\n\r\n",
		"no media":     "HTTP/1.0 200 OK\r\n\r\n",
		"binary":       "HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n",
		"ambiguous":    "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nContent-Type: text/html\r\n\r\n",
		"partial":      "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 20\r\n\r\nshort",
		"compression":  "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\nContent-Encoding: gzip\r\n\r\n",
		"encoding":     "HTTP/1.0 200 OK\r\nContent-Type: text/html; charset=utf-7\r\n\r\n",
		"invalid UTF8": "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\n\xff",
		"large body":   "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\n" + strings.Repeat("a", previewLimit+1),
		"large header": "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nX-Long: " + strings.Repeat("a", headerLimit) + "\r\n\r\n",
	} {
		t.Run(name, func(t *testing.T) {
			if _, data, err := parsePreview(raw); err == nil || len(data) != 0 {
				t.Fatal("unsafe guest response accepted")
			}
		})
	}
}

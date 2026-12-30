// SPDX-License-Identifier: AGPL-3.0-only

package web

import (
	"bytes"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

func request(method, target string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	Handler().ServeHTTP(w, httptest.NewRequest(method, target, nil))
	return w
}

func TestConsole(t *testing.T) {
	page := request("GET", "/classic")
	if page.Code != 200 || !strings.HasPrefix(page.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("unexpected index response: %d %v", page.Code, page.Header())
	}
	html := page.Body.String()
	for _, fragment := range []string{`href="/source.tar.gz"`, `src="/static/console.js"`, `href="/static/console.css"`} {
		if !strings.Contains(html, fragment) {
			t.Errorf("index missing %q", fragment)
		}
	}
	if regexp.MustCompile(`(?i)<style| style=| on\w+=|<script[^>]*>\s*[^<\s]|(?:href|src)="(?:https?:)?//`).MatchString(html) {
		t.Error("inline or third-party content in index")
	}
	for _, method := range []string{"GET", "HEAD"} {
		for _, url := range []string{"/", "/classic", "/index.html", "/static/console.js", "/static/console.css"} {
			res := request(method, url)
			if res.Code != 200 || (method == "HEAD" && res.Body.Len() > 0) {
				t.Errorf("%s %s: status %d, %d bytes", method, url, res.Code, res.Body.Len())
			}
			csp := res.Header().Get("Content-Security-Policy")
			for _, rule := range []string{"default-src 'self'", "connect-src 'self'", "script-src 'self'", "style-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"} {
				if !strings.Contains(csp, rule) {
					t.Errorf("missing CSP directive %s", rule)
				}
			}
			if strings.Contains(csp, "unsafe-") || res.Header().Get("X-Content-Type-Options") != "nosniff" || res.Header().Get("Referrer-Policy") != "no-referrer" {
				t.Errorf("unexpected security headers: %v", res.Header())
			}
		}
	}
}

func TestEmbeddedAssets(t *testing.T) {
	files, err := fs.Glob(assets, "static/*")
	if err != nil || len(files) == 0 {
		t.Fatalf("read embedded assets: %v", err)
	}
	imports := regexp.MustCompile(`from ['"]\./([^'"]+)['"]`)
	for _, name := range files {
		t.Run(name, func(t *testing.T) {
			data, err := assets.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			res := request("GET", "/"+name)
			if res.Code != 200 || !bytes.Equal(res.Body.Bytes(), data) || !bytes.Contains(data, []byte("AGPL-3.0-only")) {
				t.Errorf("asset missing, changed or unlabeled: %s", name)
			}
			contentType := res.Header().Get("Content-Type")
			switch {
			case strings.HasSuffix(name, ".js"):
				if !strings.Contains(contentType, "javascript") {
					t.Errorf("wrong module MIME type %q", contentType)
				}
				for _, match := range imports.FindAllSubmatch(data, -1) {
					if dep := request("GET", "/static/"+string(match[1])); dep.Code != 200 {
						t.Errorf("missing dependency %s", match[1])
					}
				}
				for _, unsafe := range []string{"innerHTML", "insertAdjacentHTML", "document.write(", "eval(", "console.log("} {
					if bytes.Contains(data, []byte(unsafe)) {
						t.Errorf("unsafe console primitive %s", unsafe)
					}
				}
			case strings.HasSuffix(name, ".css"):
				if !strings.HasPrefix(contentType, "text/css") || bytes.Contains(data, []byte("@import")) {
					t.Error("invalid stylesheet")
				}
			case strings.HasSuffix(name, ".svg"):
				if !strings.HasPrefix(contentType, "image/svg+xml") {
					t.Errorf("wrong image MIME type %q", contentType)
				}
			}
		})
	}
}

func TestOnlyServeAssets(t *testing.T) {
	for _, url := range []string{"/static/", "/static/../web.go", "/static/%2e%2e/web.go", "/static/missing", "/web.go", "/client.test.mjs", "/v1/jobs", "/source.tar.gz"} {
		if got := request("GET", url).Code; got != http.StatusNotFound {
			t.Errorf("GET %s: %d", url, got)
		}
	}
	for _, method := range []string{"PUT", "POST", "DELETE"} {
		if res := request(method, "/"); res.Code != http.StatusMethodNotAllowed || res.Header().Get("Allow") != "GET, HEAD" {
			t.Errorf("unexpected %s response: %d", method, res.Code)
		}
	}
}

func TestWorkbench(t *testing.T) {
	page := request("GET", "/")
	if page.Code != 200 || !strings.Contains(page.Body.String(), `href="/classic"`) || !strings.Contains(page.Body.String(), `href="/source.tar.gz"`) {
		t.Fatal("missing workbench entry points")
	}
	nonce := regexp.MustCompile(`nonce="([A-Za-z0-9+/=]+)"`).FindStringSubmatch(page.Body.String())
	if len(nonce) != 2 || strings.Contains(request("GET", "/").Body.String(), nonce[1]) || !strings.Contains(page.Header().Get("Content-Security-Policy"), "'nonce-"+nonce[1]+"'") {
		t.Fatal("per-page nonce missing or reused")
	}
	files, err := fs.Glob(assets, "ui/assets/*")
	if len(files) == 0 || err != nil {
		t.Fatal("missing production assets")
	}
	for _, name := range append(files, "ui/boot.js") {
		res := request("GET", "/static/"+name)
		if res.Code != 200 || res.Body.Len() == 0 || strings.Contains(res.Header().Get("Content-Security-Policy"), "unsafe-") {
			t.Errorf("invalid asset %s", name)
		}
		if strings.HasSuffix(name, ".js") && !strings.Contains(res.Header().Get("Content-Type"), "javascript") {
			t.Errorf("wrong MIME %s", name)
		}
	}
	for _, path := range []string{"/static/ui/.vite/manifest.json", "/static/ui/index.html", "/static/ui/assets/../index.html", "/ui/index.html", "/static/ui/boot.js.map"} {
		if request("GET", path).Code != 404 {
			t.Error("exposed " + path)
		}
	}
}

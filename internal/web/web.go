// SPDX-License-Identifier: AGPL-3.0-only

// Package web serves the self-contained Sandbox management console.
package web

import (
	"bytes"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"
)

//go:embed static/*.html static/*.css static/*.js static/*.svg
//go:embed ui/index.html ui/boot.js ui/leaf.svg ui/assets/*.js ui/assets/*.css
var assets embed.FS

const policy = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// Handler serves only the console and its assets. The server owns /v1/ and
// /source.tar.gz, including authorization for requests to the API.
func Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", policy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Cache-Control", "no-cache")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			h.Set("Allow", "GET, HEAD")
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		name := strings.TrimPrefix(r.URL.Path, "/")
		switch {
		case name == "" || name == "index.html":
			name = "ui/index.html"
		case name == "classic" || name == "classic/":
			name = "static/index.html"
		case strings.HasPrefix(name, "static/ui/assets/") || name == "static/ui/boot.js" || name == "static/ui/leaf.svg":
			name = strings.TrimPrefix(name, "static/")
			if strings.HasPrefix(name, "ui/assets/") {
				h.Set("Cache-Control", "public, max-age=31536000, immutable")
			}
		case strings.HasPrefix(name, "static/"):
		default:
			http.NotFound(w, r)
			return
		}
		if !fs.ValidPath(name) {
			http.NotFound(w, r)
			return
		}
		data, err := assets.ReadFile(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if name == "ui/index.html" {
			// An unpredictable per-response nonce authorizes only the workbench's editor and terminal styles.
			var random [24]byte
			rand.Read(random[:])
			nonce := base64.StdEncoding.EncodeToString(random[:])
			h.Set("Content-Security-Policy", strings.Replace(policy, "style-src 'self'", "style-src 'self' 'nonce-"+nonce+"'", 1))
			h.Set("Cache-Control", "no-store")
			data = bytes.ReplaceAll(data, []byte("SANDBOX_STYLE_NONCE"), []byte(nonce))
		}
		http.ServeContent(w, r, path.Base(name), time.Time{}, bytes.NewReader(data))
	})
}

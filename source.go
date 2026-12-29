// SPDX-License-Identifier: AGPL-3.0-only

// Package sandbox embeds the corresponding source at build time. Include
// explicit source patterns so data directories and developer secrets can
// never be served by pointing the server at a checkout.
package sandbox

import (
	"archive/tar"
	"compress/gzip"
	"embed"
	"io"
	"io/fs"
	"net/http"
	"strings"
)

//go:embed go.mod *.go README*.md SECURITY.md CONTRIBUTING.md THIRD_PARTY_NOTICES.md LICENSE LICENSES/*.txt
//go:embed Makefile scripts/*.sh deploy/*.service deploy/README.md api/*.md
//go:embed cmd/*/*.go internal/*/*.go internal/web/static/*.js internal/web/static/*.html
//go:embed internal/web/static/*.svg internal/web/static/*.css internal/web/*.mjs conformance/*.go sdk/*.go sdk/*.md examples/*/*.go
var source embed.FS

func Source(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", `attachment; filename="sandbox-source.tar.gz"`)
	if r.Method == http.MethodHead {
		return
	}
	if err := WriteSource(w); err != nil {
		panic(http.ErrAbortHandler)
	}
}

// WriteSource emits the same offline source distribution as the HTTP handler.
func WriteSource(w io.Writer) error {
	zip := gzip.NewWriter(w)
	archive := tar.NewWriter(zip)
	err := fs.WalkDir(source, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := source.ReadFile(path)
		if err != nil {
			return err
		}
		mode := int64(0644)
		if strings.HasSuffix(path, ".sh") {
			mode = 0755
		}
		if err = archive.WriteHeader(&tar.Header{Name: "sandbox/" + path, Size: int64(len(b)), Mode: mode}); err != nil {
			return err
		}
		_, err = archive.Write(b)
		return err
	})
	if err == nil {
		err = archive.Close()
	}
	if err == nil {
		err = zip.Close()
	}
	return err
}

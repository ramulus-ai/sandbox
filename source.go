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
//go:embed Makefile scripts/*.sh deploy/*.service deploy/*.md scripts/*.mjs conformance/*.mjs conformance/*.md knip.json api/*.md
//go:embed cmd/*/*.go internal/*/*.go internal/hardware/guest/*.go internal/hardware/cmd/*/*.go internal/web/static/*.js internal/web/static/*.html
//go:embed internal/web/static/*.svg internal/web/static/*.css internal/web/*.mjs conformance/*.go sdk/*.go sdk/*.md examples/*/*.go
//go:embed internal/web/ui/.vite/manifest.json
//go:embed internal/web/ui/index.html internal/web/ui/boot.js internal/web/ui/leaf.svg internal/web/ui/assets/*.js internal/web/ui/assets/*.css
//go:embed .node-version package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig*.json biome.json
//go:embed apps/web/*.md packages/i18n/*.md packages/workbench-ui/*.md
//go:embed apps/web/*.json apps/web/*.ts apps/web/index.html apps/web/public/*.js apps/web/public/*.svg apps/web/src/*.ts
//go:embed packages/i18n/*.json packages/i18n/src/*.ts packages/workbench-ui/*.json
//go:embed packages/workbench-ui/src/*.ts packages/workbench-ui/src/*.tsx packages/workbench-ui/src/styles/*.css
//go:embed packages/workbench-ui/src/*/*.ts packages/workbench-ui/src/*/*.tsx packages/workbench-ui/src/features/*/*.ts packages/workbench-ui/src/features/*/*.tsx
//go:embed api/contracts/*.json api/contracts/LICENSE api/contracts/src/*.ts sdk/typescript/*.json sdk/typescript/LICENSE sdk/typescript/src/*.ts
//go:embed api/contracts/*.go api/contracts/*.md api/contracts/test/*.ts api/contracts/samples/*.json
//go:embed sdk/typescript/*.md sdk/typescript/test/*.ts examples/typescript/*.mjs examples/typescript/*.json examples/typescript/*.md examples/typescript/src/*.ts examples/typescript/test/*.ts
//go:embed apps/control-plane/*.json apps/control-plane/*.md apps/control-plane/src/*.ts apps/control-plane/migrations/*.sql apps/control-plane/test/*.ts
//go:embed packages/control/*.json packages/control/*.md packages/control/src/*.ts packages/control/src/*/*.ts packages/control/test/*.ts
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

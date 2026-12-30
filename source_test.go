// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ramulus-ai/sandbox/internal/evidence"
)

func TestWriteSourceGrantInventory(t *testing.T) {
	var archive bytes.Buffer
	if err := WriteSource(&archive); err != nil {
		t.Fatal(err)
	}
	// Synthetic coverage of the actual embedded source, without signing it.
	review := evidence.Review{Files: map[string]string{"source.tar.gz": fmt.Sprintf("%x", sha256.Sum256(archive.Bytes()))}}
	for _, scope := range []string{
		"apps/", "cmd/sandbox-node/", "cmd/sandbox-store/", "cmd/sandboxd/", "deploy/", "internal/", "packages/", "scripts/",
		".node-version", "biome.json", "go.mod", "knip.json", "Makefile", "package.json", "pnpm-lock.yaml",
		"pnpm-workspace.yaml", "tsconfig.base.json", "tsconfig.browser.json", "CONTRIBUTING.md", "README.md",
		"README.zh-CN.md", "SECURITY.md", "source_test.go", "source.go",
	} {
		review.Grants = append(review.Grants, evidence.Grant{
			Scope: scope, RecordSHA256: strings.Repeat("a", 64), AGPL: true, Commercial: true,
		})
	}
	if err := review.CheckGrants(bytes.NewReader(archive.Bytes())); err != nil {
		t.Fatal(err)
	}
	review.Grants = review.Grants[:len(review.Grants)-1]
	if err := review.CheckGrants(bytes.NewReader(archive.Bytes())); err == nil || !strings.Contains(err.Error(), "source.go") {
		t.Fatal("expected missing source.go grant", err)
	}
}

func TestCorrespondingSource(t *testing.T) {
	w := httptest.NewRecorder()
	Source(w, httptest.NewRequest("GET", "/source.tar.gz", nil))
	z, err := gzip.NewReader(w.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	a := tar.NewReader(z)
	files := map[string]bool{}
	for {
		header, err := a.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		name, ok := strings.CutPrefix(header.Name, "sandbox/")
		if !ok || !fs.ValidPath(name) || header.Typeflag != tar.TypeReg || files[name] {
			t.Fatal("unexpected source entry", header.Name)
		}
		b, err := io.ReadAll(a)
		if err != nil {
			t.Fatal(err)
		}
		want, err := os.ReadFile(name)
		if err != nil || !bytes.Equal(want, b) {
			t.Fatal("source mismatch", name)
		}
		if strings.HasSuffix(name, ".sh") && header.Mode&0100 == 0 {
			t.Error("script not executable", name)
		}
		files[name] = true
	}
	for _, path := range []string{"LICENSE", ".node-version", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "tsconfig.browser.json", "biome.json", "knip.json", "go.mod", "Makefile", "apps", "packages", "cmd", "internal", "deploy", "api", "scripts", "conformance", "examples", "sdk", "LICENSES"} {
		err := filepath.WalkDir(path, func(name string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() && (d.Name() == "node_modules" || d.Name() == "dist" || (d.Name() == ".vite" && filepath.ToSlash(name) != "internal/web/ui/.vite") || d.Name() == "coverage") {
				return filepath.SkipDir
			}
			if !d.IsDir() && (!strings.HasPrefix(d.Name(), ".") || d.Name() == ".node-version") && !files[filepath.ToSlash(name)] {
				t.Error("missing from source download", name)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

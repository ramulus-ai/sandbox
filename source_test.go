// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"io/fs"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
	for _, path := range []string{"LICENSE", "go.mod", "Makefile", "cmd", "internal", "deploy", "api", "scripts", "conformance", "examples", "sdk", "LICENSES"} {
		err := filepath.WalkDir(path, func(name string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !d.IsDir() && !strings.HasPrefix(d.Name(), ".") && !files[filepath.ToSlash(name)] {
				t.Error("missing from source download", name)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

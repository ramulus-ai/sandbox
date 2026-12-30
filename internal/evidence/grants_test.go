// SPDX-License-Identifier: AGPL-3.0-only

package evidence

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"
)

func testGrant(scope string) Grant {
	return Grant{Scope: scope, RecordSHA256: strings.Repeat("b", 64), AGPL: true, Commercial: true}
}

func testSource(t *testing.T, names ...string) []byte {
	t.Helper()
	var headers []tar.Header
	for _, name := range names {
		headers = append(headers, tar.Header{Name: "sandbox/" + name, Mode: 0644, Size: 1})
	}
	return gzipSource(t, sourceTar(t, headers...))
}

func sourceTar(t *testing.T, headers ...tar.Header) []byte {
	t.Helper()
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for _, header := range headers {
		if err := w.WriteHeader(&header); err != nil {
			t.Fatal(err)
		}
		if header.Size > 0 {
			if _, err := w.Write([]byte("x")); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func gzipSource(t *testing.T, data []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	z := gzip.NewWriter(&b)
	if _, err := z.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func checkTestGrants(src []byte, grants ...Grant) error {
	r := Review{Files: map[string]string{"source.tar.gz": fmt.Sprintf("%x", sha256.Sum256(src))}, Grants: grants}
	return r.CheckGrants(bytes.NewReader(src))
}

func TestCoreGrantScopes(t *testing.T) {
	src := testSource(t, "source.go", "internal/server/state.go", "internal/server/jobs.go",
		"api/contracts/src/public.ts", "sdk/typescript/src/client.ts", "cmd/sandbox/main.go",
		"examples/demo/main.go", "conformance/client_test.go", "LICENSE", "LICENSES/web-notices.txt",
		"THIRD_PARTY_NOTICES.md", "internal/web/ui/assets/vendor.js")
	root, dir := testGrant("source.go"), testGrant("internal/server/")
	other := dir
	other.RecordSHA256 = strings.Repeat("a", 64)
	if err := checkTestGrants(src, root, dir, other, testGrant("internal/"), testGrant("internal/server/state.go")); err != nil {
		t.Fatal(err)
	}
	other.AGPL = false
	if err := checkTestGrants(src, root, dir, other); err == nil {
		t.Error("overlap hid incomplete contributor record")
	}
	other.AGPL, other.RecordSHA256 = true, "bad digest"
	if err := checkTestGrants(src, root, dir, other); err == nil {
		t.Error("overlap hid malformed record digest")
	}
	if err := checkTestGrants(src); err == nil {
		t.Error("accepted no grants")
	}
	for _, scope := range []string{
		"", ".", "./", "/", "core", "*", "internal/**", "sandbox/source.go", "/source.go", "source.go/",
		"internal/server", "internal/server//", "internal/./server/", "internal/../source.go", "internal\\server/",
		" source.go", "source.go\n", "source.go ", "SOURCE.GO", "internal/serv/", "internal/server/stat.go",
		"api/", "sdk/", "cmd/", "cmd/sandbox/", "examples/", "conformance/", "LICENSE", "LICENSES/",
		"THIRD_PARTY_NOTICES.md", "internal/web/ui/",
	} {
		if err := checkTestGrants(src, root, dir, testGrant(scope)); err == nil {
			t.Errorf("accepted invalid or unmatched scope %q", scope)
		}
	}
	for _, missing := range []string{
		"internal/server2/new.go", "internal/web/static/console.js", "cmd/sandboxd/main.go", "cmd/sandbox-node/main.go",
		"cmd/sandbox-store/main.go", "apps/web/public/leaf.svg", "packages/control/src/index.ts", "scripts/build.sh",
		"deploy/README.md", ".node-version", "Makefile", "api-extra/info.ts", "new-module/new.txt",
	} {
		data := testSource(t, "source.go", "internal/server/state.go", missing)
		if err := checkTestGrants(data, root, dir); err == nil || !strings.Contains(err.Error(), missing) {
			t.Errorf("expected missing grant for %s, got %v", missing, err)
		}
	}
}

func TestGrantArchiveRejected(t *testing.T) {
	const path = "sandbox/internal/a.go"
	file := tar.Header{Name: path, Size: 1}
	raw := sourceTar(t, file)
	valid := gzipSource(t, raw)
	corrupt := bytes.Clone(valid)
	corrupt[len(corrupt)-8] ^= 1
	for name, src := range map[string][]byte{
		"empty":           testSource(t),
		"no core files":   testSource(t, "api/doc.md"),
		"unreadable":      []byte("opaque bytes"),
		"short gzip":      valid[:len(valid)-1],
		"bad checksum":    corrupt,
		"short tar":       gzipSource(t, raw[:512]),
		"missing end":     gzipSource(t, raw[:len(raw)-512]),
		"second tar":      gzipSource(t, append(bytes.Clone(raw), raw...)),
		"second gzip":     append(bytes.Clone(valid), valid...),
		"trailing bytes":  append(bytes.Clone(valid), 1),
		"wrong root":      gzipSource(t, sourceTar(t, file, tar.Header{Name: "other/internal/x"})),
		"absolute":        gzipSource(t, sourceTar(t, file, tar.Header{Name: "/sandbox/internal/x"})),
		"duplicate":       testSource(t, "internal/a.go", "internal/a.go"),
		"case collision":  testSource(t, "internal/a.go", "internal/A.go"),
		"file as parent":  testSource(t, "internal/a.go", "internal/a.go/sub"),
		"file as child":   testSource(t, "internal/a.go/sub", "internal/a.go"),
		"excluded alias":  testSource(t, "internal/a.go", "api/x", "api/x"),
		"noncanonical":    testSource(t, "internal/a.go", "internal//b"),
		"backslash":       testSource(t, "internal/a.go", "internal/b\\c"),
		"traversal":       testSource(t, "internal/a.go", "api/../internal/b"),
		"dot":             testSource(t, "internal/a.go", "internal/./b"),
		"oversize path":   testSource(t, "internal/a.go", "internal/"+strings.Repeat("b", 513)),
		"dependency tree": testSource(t, "internal/a.go", "internal/node_modules/pkg/x"),
		"special file":    gzipSource(t, sourceTar(t, file, tar.Header{Name: "sandbox/internal/b", Typeflag: tar.TypeFifo})),
		"symlink":         gzipSource(t, sourceTar(t, file, tar.Header{Name: "sandbox/internal/b", Typeflag: tar.TypeSymlink, Linkname: path})),
		"hard link":       gzipSource(t, sourceTar(t, file, tar.Header{Name: "sandbox/internal/b", Typeflag: tar.TypeLink, Linkname: path})),
	} {
		t.Run(name, func(t *testing.T) {
			// Give each corrupt archive its own correct digest.
			if err := checkTestGrants(src, testGrant("internal/")); err == nil {
				t.Fatal("accepted invalid source archive")
			}
		})
	}
}

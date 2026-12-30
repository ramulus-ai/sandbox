// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

// Opt in with an absolute path to an already installed pnpm 10.28.1.
// This tests the exact guest bootstrap against synthetic inputs in private
// directories. Docker mount policy is tested separately.
func TestTemplateOfflineRebuild(t *testing.T) {
	pnpm := os.Getenv("SANDBOX_TEST_PNPM")
	if pnpm == "" {
		t.Skip("set SANDBOX_TEST_PNPM to an installed pnpm 10.28.1 executable")
	}
	if !filepath.IsAbs(pnpm) {
		t.Fatal("pnpm executable must be absolute")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	bin := t.TempDir()
	must(os.Symlink(pnpm, filepath.Join(bin, "pnpm")))
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	command := func(dir string, argv ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=" + bin + ":" + os.Getenv("PATH"), "CI=true", "HOME=" + t.TempDir(),
			"TMPDIR=" + t.TempDir(), "COREPACK_ENABLE_NETWORK=0", "COREPACK_ENABLE_PROJECT_SPEC=0", "npm_config_manage_package_manager_versions=false",
			"XDG_CACHE_HOME=" + filepath.Join(dir, ".cache"), "npm_config_fetch_retries=0",
			"npm_config_registry=http://127.0.0.1:1/"}
		return cmd
	}

	// Seed a fresh store from exactly one loopback tarball, then shut the
	// fixture down before any build. No registry or machine store is used.
	var pkg bytes.Buffer
	gz := gzip.NewWriter(&pkg)
	archive := tar.NewWriter(gz)
	for _, file := range []struct{ name, body string }{
		{"package.json", `{"name":"sandbox-dep","version":"1.0.0","main":"index.js"}`},
		{"index.js", `module.exports = "from approved dependency"`},
	} {
		must(archive.WriteHeader(&tar.Header{Name: "package/" + file.name, Size: int64(len(file.body)), Mode: 0644}))
		_, err := io.WriteString(archive, file.body)
		must(err)
	}
	must(archive.Close())
	must(gz.Close())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sandbox-dep.tgz" {
			http.NotFound(w, r)
			return
		}
		w.Write(pkg.Bytes())
	}))
	defer server.Close()
	sum := sha512.Sum512(pkg.Bytes())
	lock := fmt.Sprintf(`lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .:
    dependencies:
      sandbox-dep:
        specifier: 1.0.0
        version: 1.0.0
packages:
  sandbox-dep@1.0.0:
    resolution: {integrity: sha512-%s, tarball: '%s/sandbox-dep.tgz'}
snapshots:
  sandbox-dep@1.0.0: {}
`, base64.StdEncoding.EncodeToString(sum[:]), server.URL)
	manifest := `{"name":"offline-demo","private":true,"dependencies":{"sandbox-dep":"1.0.0"}}`
	source := `const fs = require("fs")
fs.mkdirSync("dist", { recursive: true })
fs.writeFileSync("dist/report.txt",require("sandbox-dep"))
fs.writeFileSync(".cache/disposable","temporary")
`
	project, seed := t.TempDir(), t.TempDir()
	must(os.WriteFile(filepath.Join(project, LockFile), []byte(lock), 0600))
	must(os.WriteFile(filepath.Join(project, "package.json"), []byte(manifest), 0600))
	cmd := command(project, pnpm, "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--store-dir", seed)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("preheat: %v\n%s", err, output)
	}
	server.Close()
	store := volume.Store{Root: filepath.Join(t.TempDir(), "volumes"), BackupRoot: filepath.Join(t.TempDir(), "snapshots"), Key: bytes.Repeat([]byte{0x27}, 32)}
	const (
		original = "vol_11111111111111111111111111111111"
		restored = "vol_22222222222222222222222222222222"
		snapshot = "snap_33333333333333333333333333333333"
		scratch  = "env_44444444444444444444444444444444"
	)
	must(store.Create(original))
	for name, body := range map[string]string{LockFile: lock, "package.json": manifest, "build.cjs": source} {
		must(store.Put(original, name, strings.NewReader(body)))
	}
	profile := testTemplate()
	profile.Command = []string{"node", "build.cjs"}
	profile.LockSHA256 = fmt.Sprintf("%x", sha256.Sum256([]byte(lock)))
	build := func(id, layer string) error {
		// Use empty directories in place of the container's per-job tmpfs.
		work := t.TempDir()
		for _, name := range Excluded() {
			must(os.Mkdir(filepath.Join(work, name), 0700))
		}
		must(store.CheckSource(ctx, id, ".", LockFile, profile.LockSHA256, Excluded()))
		must(store.Create(scratch))
		defer func() { must(store.Delete(scratch)) }()
		r := templateRun{profile, store.Path(scratch)}
		argv := r.argv()
		argv[4], argv[5], argv[6] = store.Path(id), layer, r.output
		cmd := command(work, argv...)
		cmd.Env = append(cmd.Env, "npm_config_offline=true")
		if output, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("guest: %w\n%s", err, output)
		}
		return store.PublishArtifacts(ctx, scratch, id, ".", profile.Artifacts)
	}
	if err := build(original, t.TempDir()); err == nil || !strings.Contains(err.Error(), "preheat the offline store") {
		t.Fatalf("missing offline package must fail closed: %v", err)
	}
	for _, id := range []string{original, restored} {
		if id == restored {
			must(store.Snapshot(ctx, original, snapshot))
			must(store.Restore(ctx, snapshot, id))
			// A rebuild must produce a fresh artifact even with a previous output.
			must(store.Put(id, "dist/report.txt", strings.NewReader("stale output")))
		}
		must(build(id, seed))
		files, err := store.List(id)
		must(err)
		if len(files) != 4 {
			t.Fatalf("unexpected persistent files: %+v", files)
		}
		for name, want := range map[string]string{LockFile: lock, "package.json": manifest, "build.cjs": source, "dist/report.txt": "from approved dependency"} {
			data, err := os.ReadFile(filepath.Join(store.Path(id), name))
			must(err)
			if string(data) != want {
				t.Fatalf("unexpected bytes for %s", name)
			}
		}
		must(store.Export(ctx, id, io.Discard))
	}
}

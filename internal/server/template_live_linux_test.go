// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux && sandbox_template_live

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

const liveManifest = `{"name":"offline-example","private":true,"packageManager":"pnpm@10.28.1","dependencies":{"sandbox-local":"1.0.0"}}`

// Generate a real lockfile and preheat the immutable store. The only package
// comes from a single-use registry on the seeder's isolated loopback. All
// inputs, the tarball, the registry and node_modules disappear with /tmp.
const livePreheat = `
set -eu
test "$(pnpm --version)" = 10.28.1
test ! -e /opt/ramulus/pnpm-store
cd /tmp
mkdir package
echo '{"name":"sandbox-local","version":"1.0.0","main":"index.js"}' > package/package.json
echo 'module.exports = text => text.toUpperCase()' > package/index.js
tar czf local.tgz package
printf %s "$1" > package.json
node <<'JS'
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const archive = fs.readFileSync('local.tgz')
const integrity = 'sha512-' + require('node:crypto').createHash('sha512').update(archive).digest('base64')
const origin = () => 'http://127.0.0.1:' + registry.address().port
const registry = require('node:http').createServer((req, res) => {
  if (req.url === '/local.tgz') return res.end(archive)
  if (req.url !== '/sandbox-local') return res.writeHead(404).end()
  const pkg = { ...require('./package/package.json'), dist: { integrity, tarball: origin() + '/local.tgz' } }
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ name: pkg.name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: pkg } }))
})
registry.listen(0, '127.0.0.1', () => {
  const child = spawn('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile',
    '--verify-store-integrity', '--store-dir=/opt/ramulus/pnpm-store', '--fetch-retries=0',
    '--registry=' + origin() + '/'], { stdio: ['ignore', 2, 2] })
  child.on('close', code => { registry.close(); process.exitCode = code ?? 1 })
})
JS
cat pnpm-lock.yaml
`

// Each run leaves markers on every disposable filesystem. A reused mount or
// a stale output copied from the snapshot must fail even if the bytes match.
const liveBuild = `
const assert = require('node:assert/strict')
const fs = require('node:fs')
assert.notEqual(process.getuid(), 0)
if (process.argv[2] === 'input') {
  assert.equal(fs.readFileSync('/tmp/ramulus-input', 'utf8'), 'fixed test input\n')
  assert(!fs.existsSync('/output/.sandbox-input'))
} else {
  assert(!fs.existsSync('/tmp/ramulus-input'))
}
assert.equal(process.env.npm_config_offline, 'true')
assert(!fs.existsSync('dist/report.txt'))
assert(Object.values(require('node:os').networkInterfaces()).flat().every(addr => addr.internal))
const mounts = fs.readFileSync('/proc/mounts', 'utf8').trim().split('\n').map(line => line.split(' '))
assert(mounts.some(([, target, , flags]) => target === '/source' && flags.split(',').includes('ro')))
for (const dir of ['/workspace', '/workspace/node_modules', '/workspace/.pnpm-store', '/workspace/.cache']) {
  assert(mounts.some(([, target, type]) => target === dir && type === 'tmpfs'), dir)
  fs.writeFileSync(dir + '/run-marker', 'temporary', { flag: 'wx' })
}
const transform = require('sandbox-local')
fs.mkdirSync('dist', { recursive: true })
fs.writeFileSync('dist/report.txt', transform('from the offline store\n'))
console.log('built with ' + process.version)
`

// This helper only runs with an explicit local image. Leave the input image,
// other tags and the daemon's build cache alone, including on a test failure.
func preheatLiveTemplate(t *testing.T, base string) (string, string) {
	t.Helper()
	docker := func(args ...string) string {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "docker", args...)
		cmd.WaitDelay = time.Second
		out, err := cmd.Output()
		if err != nil {
			if exit, ok := err.(*exec.ExitError); ok {
				t.Fatalf("docker %s: %v: %.2048s", args[0], err, exit.Stderr)
			}
			t.Fatalf("docker %s: %v", args[0], err)
		}
		return string(out)
	}
	host := strings.TrimSpace(docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"))
	if !strings.HasPrefix(host, "unix:///") {
		t.Fatal("the template rehearsal needs a local Docker Unix socket")
	}
	t.Setenv("DOCKER_CONTEXT", "")
	t.Setenv("DOCKER_HOST", host)
	t.Setenv("DOCKER_CONFIG", t.TempDir())
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if err := (runner.Docker{}).CheckImage(ctx, base); err != nil {
		t.Fatal(err)
	}
	id := strings.TrimSpace(docker("create", "--pull=never", "--network=none", "--no-healthcheck",
		"--user=0:0", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--log-driver=none",
		"--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=128",
		"--tmpfs=/tmp:rw,nosuid,nodev,size=64m,mode=1777", "--env=HOME=/tmp", "--env=CI=true",
		"--env=COREPACK_ENABLE_NETWORK=0", "--env=npm_config_manage_package_manager_versions=false",
		"--entrypoint=/bin/sh", "--", base, "-ec", livePreheat, "preheat", liveManifest))
	defer docker("rm", "-f", id)
	lock := docker("start", "--attach", id)
	if !strings.Contains(lock, "sandbox-local@1.0.0") || !strings.Contains(lock, "sha512-") {
		t.Fatal("pnpm did not produce a locked local package")
	}
	image := strings.TrimSpace(docker("commit", "--change", "CMD [\"/bin/sh\"]",
		"--change", "LABEL dev.ramulus.sandbox.trust-domain=lab dev.ramulus.sandbox.project=demo "+
			"dev.ramulus.sandbox.package-manager=pnpm@10.28.1 dev.ramulus.sandbox.lock-sha256="+hash([]byte(lock))+
			" dev.ramulus.sandbox.rehearsal="+id, id))
	t.Cleanup(func() { docker("image", "rm", "--no-prune", image) })
	return image, lock
}

func TestLinuxDockerTemplateRestore(t *testing.T) {
	base := os.Getenv("SANDBOX_TEST_TEMPLATE_NODE_IMAGE")
	if base == "" {
		t.Skip("set SANDBOX_TEST_TEMPLATE_NODE_IMAGE to a local Node/pnpm 10.28.1 image ID")
	}
	if !regexp.MustCompile(`^sha256:[0-9a-f]{64}$`).MatchString(base) {
		t.Fatal("use a full local sha256 image ID")
	}
	image, lock := preheatLiveTemplate(t, base)
	cfg := config(t)
	cfg.Limits.Concurrent = 1
	cfg.Image = base
	backend := runner.Docker{}
	f := setup(t, cfg, backend)
	original := f.volume()
	source := map[string]string{"package.json": liveManifest, runner.LockFile: lock, "build.cjs": liveBuild}
	for name, body := range source {
		f.request("PUT", "volumes/"+original+"/file?path="+name, "upload-"+name, body, 200)
	}
	f.Close()

	const artifact = "dist/report.txt"
	const want = "FROM THE OFFLINE STORE\n"
	a := approval{
		ID: "demo", Name: "Offline build", Version: "1", VolumeIDs: []string{original},
		Template: runner.Template{
			ProjectID: "demo", Image: image, Architecture: runtime.GOARCH,
			PackageManager: "pnpm@10.28.1", LockSHA256: hash([]byte(lock)), Workdir: ".", TempMB: 64,
			Command: []string{"node", "build.cjs"}, Artifacts: []string{artifact},
		},
	}
	cfg.TemplatesFile = filepath.Join(t.TempDir(), "catalog.json")
	saveCatalog(t, cfg, a)
	f = setup(t, cfg, backend)
	if !strings.Contains(f.get("templates", 200), a.LockSHA256) {
		t.Fatal("template missing from catalog")
	}
	body := func(id string) string {
		req := map[string]any{"templateId": a.ID, "version": a.Version, "cpus": 1, "memoryMB": 512, "timeoutSeconds": 60, "volumeId": id}
		if a.Fetch != nil {
			req["inputSHA256"] = a.Fetch.SHA256
		}
		return string(encode(req))
	}
	verify := func(id string) string {
		t.Helper()
		prefix := "volumes/" + id + "/"
		var files struct{ Items []struct{ Path string } }
		if json.Unmarshal([]byte(f.get(prefix+"files", 200)), &files) != nil || len(files.Items) != len(source)+1 {
			t.Fatalf("unexpected persistent files: %+v", files.Items)
		}
		for name, expected := range source {
			if f.get(prefix+"file?path="+name, 200) != expected {
				t.Fatalf("changed source %s", name)
			}
		}
		output := f.get(prefix+"file?path="+artifact, 200)
		if output != want {
			t.Fatal("unexpected build artifact")
		}
		for _, name := range runner.Excluded() {
			if _, err := os.Lstat(filepath.Join(f.store.Path(id), name)); !os.IsNotExist(err) {
				t.Fatalf("persistent %s: %v", name, err)
			}
		}
		return hash([]byte(output))
	}
	run := func(id, key string) string {
		t.Helper()
		accepted := f.post("template-runs", key, body(id), 202)
		job := field(accepted, "id")
		if job == "" || field(accepted, "image") != image || field(accepted, "network") != "none" ||
			field(accepted, "volumeId") != id || field(accepted, "templateId") != a.ID || field(accepted, "templateVersion") != a.Version {
			t.Fatal("unexpected template admission")
		}
		deadline := time.Now().Add(90 * time.Second)
		var result Job
		for {
			if err := json.Unmarshal([]byte(f.get("jobs/"+job, 200)), &result); err != nil {
				t.Fatal(err)
			}
			if result.State != "running" || time.Now().After(deadline) {
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
		if result.State != "succeeded" || !result.Cleanup || result.ExitCode != 0 || !strings.Contains(result.Stdout, "built with v") {
			t.Fatalf("build %s: %s, exit %d, cleanup %v, stdout %.1024q, stderr %.1024q",
				result.State, result.Error, result.ExitCode, result.Cleanup, result.Stdout, result.Stderr)
		}
		digest := verify(id)
		t.Logf("%s: %s, cleanup confirmed, lock %s, artifact %s", key, job, a.LockSHA256, digest)
		return job
	}
	first := run(original, "first-build")
	snapshot := field(f.post("volumes/"+original+"/snapshots", "save-build", "{}", 201), "id")
	restored := field(f.post("snapshots/"+snapshot+"/restore", "restore-build", `{"name":"restored"}`, 201), "id")
	if restored == "" || restored == original {
		t.Fatal("restore did not allocate a new volume")
	}
	verify(restored)
	archive := f.get("volumes/"+original+"/export", 200)
	imported := field(f.post("volumes/import?name=portable", "import-build", archive, 201), "id")
	if imported == "" || imported == original || imported == restored {
		t.Fatal("portable import did not allocate a new volume")
	}
	verify(imported)
	f.post("template-runs", "unapproved-copy", body(restored), 404)
	target := "volumes/" + restored + "/file?path=" + artifact
	f.request("PUT", target, "stale-output", "stale", 200)
	if f.get(target, 200) != "stale" {
		t.Fatal("restore rehearsal did not replace the previous output")
	}
	f.Close()

	a.VolumeIDs = append(a.VolumeIDs, restored)
	saveCatalog(t, cfg, a)
	f = setup(t, cfg, backend)
	if run(restored, "restored-build") == first {
		t.Fatal("restore reused the original job")
	}
	verify(original)
	f.Close()

	// The isolated TLS mirror is reached only by the host. The guest
	// consumes the fixed input on tmpfs without gaining a network route.
	a.Version = "2"
	a.Command = append(a.Command, "input")
	a.Fetch = approvedInput()
	cfg.TemplateFetchIP = testMirror
	saveCatalog(t, cfg, a)
	origin := testOrigin(t, func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, inputContent) })
	f = setup(t, cfg, backend)
	f.origin = origin
	run(restored, "approved-input-build")
	verify(original)
}

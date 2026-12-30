// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

const sampleLock = "fixture-lock-v1\n"
const sampleOutput = "test build\n"

type managedEngine struct {
	testEngine
	managed         atomic.Int32
	badOutput, hold atomic.Bool
}

func (e *managedEngine) CheckTemplate(ctx context.Context, p runner.Template) error {
	if err := p.Validate(); err != nil {
		return err
	}
	if p.TrustDomain != "lab" || p.ProjectID != "demo" || p.LockSHA256 != hash([]byte(sampleLock)) {
		return errors.New("unapproved template")
	}
	return e.Check(ctx)
}

func (e *managedEngine) RunTemplate(ctx context.Context, s runner.Spec, p runner.Template, out string) (runner.Result, error) {
	e.managed.Add(1)
	if s.Command != nil || s.Network != "none" || s.Image != p.Image || filepath.Base(s.Workspace) != "web" ||
		s.CPUs != 1 || s.MemoryMB != 128 || s.Pids != 128 || s.OutputBytes == 0 || p.Command[0] != "build" {
		return runner.Result{ExitCode: -1}, errors.New("invalid managed execution")
	}
	if err := os.Mkdir(filepath.Join(out, "dist"), 0700); err != nil {
		return runner.Result{}, err
	}
	if err := os.WriteFile(filepath.Join(out, "dist/report"), []byte(sampleOutput), 0600); err != nil {
		return runner.Result{}, err
	}
	if e.badOutput.Load() {
		if err := os.Symlink("dist/report", filepath.Join(out, "other")); err != nil {
			return runner.Result{}, err
		}
	}
	if e.hold.Load() {
		<-ctx.Done()
		return runner.Result{ExitCode: -1}, ctx.Err()
	}
	return runner.Result{Stdout: "built"}, nil
}

func saveCatalog(t *testing.T, cfg Config, items ...approval) {
	t.Helper()
	data := encode(map[string]any{"trustDomain": "lab", "items": items})
	if err := os.WriteFile(cfg.TemplatesFile, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func provisionTemplate(t *testing.T) (Config, approval, *managedEngine) {
	t.Helper()
	cfg := config(t)
	f := setup(t, cfg, new(testEngine))
	if strings.Contains(f.get("info", 200), `"templates"`) {
		t.Fatal("unconfigured templates announced")
	}
	f.get("templates", 404)
	f.post("template-runs", "disabled-run", "{}", 404)
	id := f.volume()
	f.request("PUT", "volumes/"+id+"/file?path=web/pnpm-lock.yaml", "seed-lock", sampleLock, 200)
	f.request("PUT", "volumes/"+id+"/file?path=web/package.json", "seed-source", `{"name":"demo"}`, 200)
	f.Close()
	a := approval{
		ID: "demo", Name: "Offline example", Version: "1", VolumeIDs: []string{id},
		Template: runner.Template{
			ProjectID: "demo", Image: "sha256:" + strings.Repeat("a", 64), Architecture: "amd64",
			PackageManager: "pnpm@10.28.1", LockSHA256: hash([]byte(sampleLock)), Workdir: "web", TempMB: 64,
			Command: []string{"build", "operator-argument"}, Artifacts: []string{"dist/report"},
		},
	}
	cfg.TemplatesFile = filepath.Join(t.TempDir(), "catalog.json")
	saveCatalog(t, cfg, a)
	return cfg, a, new(managedEngine)
}

func templateBody(id string) string {
	return fmt.Sprintf(`{"templateId":"demo","version":"1","memoryMB":128,"volumeId":%q}`, id)
}

func TestManagedJobAndRestore(t *testing.T) {
	cfg, a, e := provisionTemplate(t)
	if err := CheckTemplates(t.Context(), cfg, e); err != nil {
		t.Fatal(err)
	}
	f := setup(t, cfg, e)
	id := a.VolumeIDs[0]
	path := "volumes/" + id
	if !strings.Contains(f.get("info", 200), `"templates"`) {
		t.Fatal("missing feature")
	}
	list := f.get("templates", 200)
	for _, v := range []string{a.ID, a.Name, a.Image, a.LockSHA256, runner.LockFile, "node_modules", ".pnpm-store", ".cache", "dist/report"} {
		if !strings.Contains(list, v) {
			t.Fatalf("missing template metadata %q", v)
		}
	}
	if strings.Contains(list, "operator-argument") || strings.Contains(list, "trustDomain") {
		t.Fatal("private policy exposed")
	}
	oldTag := f.revision(id+"/file-revision?path=web/package.json", "", "", "", 200).Header().Get("ETag")
	accepted := f.post("template-runs", "demo-build", templateBody(id), 202)
	if field(accepted, "image") != a.Image || field(accepted, "templateId") != a.ID || field(accepted, "templateVersion") != a.Version ||
		field(accepted, "network") != "none" || field(accepted, "volumeId") != id || strings.Contains(accepted, "operator-argument") {
		t.Fatal("invalid job")
	}
	job := field(accepted, "id")
	report := f.wait(job, "succeeded")
	if !strings.Contains(report, `"cleanup":true`) || field(report, "stdout") != "built" {
		t.Fatal("cleanup or output missing")
	}
	if f.post("template-runs", "demo-build", templateBody(id), 202) != accepted || e.managed.Load() != 1 || e.runs.Load() != 0 {
		t.Fatal("duplicate launch or fallback")
	}
	f.post("template-runs", "demo-build", strings.Replace(templateBody(id), "128", "129", 1), 409)
	receipt := f.get("operations/by-key/demo-build", 200)
	if field(receipt, "action") != "template.run" || field(receipt, "resourceId") != job || field(receipt, "state") != "succeeded" {
		t.Fatal("unexpected receipt")
	}
	f.revision(id+"/file-revision?path=web/package.json", "old-save", "no", oldTag, 412)
	snap := field(f.post(path+"/snapshots", "snap-built", "{}", 201), "id")
	copyID := field(f.post("snapshots/"+snap+"/restore", "restore-demo", `{"name":"restored"}`, 201), "id")
	imported := field(f.post("volumes/import?name=imported", "import-demo", f.get(path+"/export", 200), 201), "id")
	for _, v := range []string{id, copyID, imported} {
		prefix := "volumes/" + v + "/file?path=web/"
		if f.get(prefix+"pnpm-lock.yaml", 200) != sampleLock || f.get(prefix+"package.json", 200) != `{"name":"demo"}` ||
			f.get(prefix+"dist/report", 200) != sampleOutput {
			t.Fatal("migration lost source or declared artifact")
		}
		files := f.get("volumes/"+v+"/files", 200)
		if strings.Count(files, `"path"`) != 3 || strings.Contains(files, "node_modules") {
			t.Fatal("archive contains temporary files")
		}
	}
	f.post("template-runs", "before-approval", templateBody(copyID), 404)
	f.Close()
	a.VolumeIDs = append(a.VolumeIDs, copyID)
	saveCatalog(t, cfg, a)
	f = setup(t, cfg, e)
	if f.post("template-runs", "demo-build", templateBody(id), 202) != accepted || e.managed.Load() != 1 {
		t.Fatal("restart replay")
	}
	next := f.post("template-runs", "approved-copy", templateBody(copyID), 202)
	f.wait(field(next, "id"), "succeeded")
	if e.managed.Load() != 2 {
		t.Fatal("restored build not executed")
	}
	f.Close()
	a.Command = []string{"different"}
	saveCatalog(t, cfg, a)
	if opened, err := Open(cfg, e); err == nil {
		opened.Close()
		t.Fatal("reused an approved version for different execution")
	}
}

func TestTemplateRunRejectsUnapprovedInputs(t *testing.T) {
	cfg, a, e := provisionTemplate(t)
	if s, err := Open(cfg, new(testEngine)); err == nil {
		s.Close()
		t.Fatal("backend silently downgraded")
	}
	f := setup(t, cfg, e)
	id := a.VolumeIDs[0]
	params := templateBody(id)
	for i, field := range []string{`"command":["other"]`, `"image":"other"`, `"network":"egress"`, `"workdir":"."`, `"env":{}`,
		`"mounts":[]`, `"version":"1"`, `"TemplateId":"demo"`, `"cpus":null`, `"cpus":2`, `"timeoutSeconds":0`} {
		f.post("template-runs", fmt.Sprintf("invalid-%d", i), strings.TrimSuffix(params, "}")+","+field+"}", 400)
	}
	f.post("template-runs", "no-volume", `{"templateId":"demo","version":"1"}`, 400)
	f.post("template-runs", "no-version", fmt.Sprintf(`{"templateId":"demo","volumeId":%q}`, id), 400)
	f.post("template-runs", "new-version", strings.Replace(params, `"1"`, `"2"`, 1), 404)
	f.post("template-runs", "new-template", strings.Replace(params, "demo", "unknown", 1), 404)
	f.post("jobs", "plain-route", params, 400)
	e.offline.Store(true)
	if !strings.Contains(f.post("template-runs", "missing-image", params, 503), "template_unavailable") {
		t.Fatal("misreported image failure")
	}
	e.offline.Store(false)
	prefix := "volumes/" + id + "/file?path=web/"
	f.request("PUT", prefix+"pnpm-lock.yaml", "change-lock", "other", 200)
	if !strings.Contains(f.post("template-runs", "stale-lock", params, 409), "template_mismatch") {
		t.Fatal("ignored mismatched lockfile")
	}
	f.request("PUT", prefix+"pnpm-lock.yaml", "repair-lock", sampleLock, 200)
	f.request("PUT", prefix+"node_modules/preexisting", "seed-cache", "keep", 200)
	f.post("template-runs", "nonempty-cache", params, 409)
	if f.get(prefix+"node_modules/preexisting", 200) != "keep" || e.managed.Load() != 0 || e.runs.Load() != 0 {
		t.Fatal("unapproved job or source mutation")
	}
}

func TestTemplateScopeAndRevocation(t *testing.T) {
	cfg, a, e := provisionTemplate(t)
	first := a.VolumeIDs[0]
	other := "vol_" + strings.Repeat("b", 32)
	a.VolumeIDs = append(a.VolumeIDs, other)
	saveCatalog(t, cfg, a)
	f := setup(t, cfg, e)
	hidden := field(f.post("volumes", "new-workspace", `{"name":"hidden"}`, 201), "id")
	for i, id := range []string{first, hidden} {
		c := f.post("credentials", fmt.Sprintf("issue-user-%d", i), fmt.Sprintf(`{"volumeId":%q,"ttlSeconds":600,"name":"device"}`, id), 201)
		dev := *f
		dev.token = field(c, "token")
		if id == hidden {
			if strings.Contains(dev.get("info", 200), `"templates"`) {
				t.Fatal("no authorized templates")
			}
			dev.get("templates", 404)
			dev.post("template-runs", "other-workspace", templateBody(first), 404)
			continue
		}
		if strings.Contains(dev.get("templates", 200), other) {
			t.Fatal("leaked another approved volume")
		}
		started := dev.post("template-runs", "scoped-run", templateBody(id), 202)
		dev.wait(field(started, "id"), "succeeded")
		f.post("credentials/"+field(c, "id")+"/revoke", "revoke-user", "{}", 200)
		dev.get("templates", 401)
		dev.post("template-runs", "scoped-run", templateBody(id), 401)
	}
	if e.managed.Load() != 1 || e.runs.Load() != 0 {
		t.Fatal("authorization failure")
	}
}

func TestTemplateFailuresAndCleanupFence(t *testing.T) {
	cfg, a, e := provisionTemplate(t)
	f := setup(t, cfg, e)
	id := a.VolumeIDs[0]
	params := templateBody(id)
	e.badOutput.Store(true)
	job := f.post("template-runs", "bad-output", params, 202)
	if field(f.wait(field(job, "id"), "failed"), "error") != "artifact_check_failed" {
		t.Fatal("unsafe output published")
	}
	output := "volumes/" + id + "/file?path=web/dist/report"
	f.get(output, 404)
	e.badOutput.Store(false)
	e.hold.Store(true)
	job = f.post("template-runs", "cancel-build", params, 202)
	f.post("template-runs", "busy-build", params, 409)
	f.post("volumes/"+id+"/snapshots", "busy-backup", "{}", 409)
	f.post("jobs/"+field(job, "id")+"/cancel", "stop-build", "{}", 200)
	f.wait(field(job, "id"), "canceled")
	f.get(output, 404)
	e.hold.Store(false)
	e.blocked.Store(true)
	job = f.post("template-runs", "lost-cleanup", params, 202)
	key := field(job, "id")
	f.wait(key, "recovery")
	f.get(output, 409)
	f.get("volumes/"+id+"/export", 409)
	scratch := f.store.Path(jobScratch(Job{ID: key}))
	if _, err := os.Stat(scratch); err != nil {
		t.Fatal("removed files with a possible writer")
	}
	f.Close()
	e.blocked.Store(false)
	cfg.TemplatesFile = ""
	f = setup(t, cfg, e)
	f.wait(key, "interrupted")
	f.get(output, 404)
	if _, err := os.Stat(scratch); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("scratch left after confirmed recovery")
	}
	f.post("template-runs", "lost-cleanup", params, 404)
	f.get("operations/by-key/lost-cleanup", 200)
}

func TestTemplateCatalogBoundary(t *testing.T) {
	cfg, a, e := provisionTemplate(t)
	for name, mutate := range map[string]func(*approval){
		"mutable version":  func(b *approval) { b.Version = "latest" },
		"any volume":       func(b *approval) { b.VolumeIDs = []string{"*"} },
		"empty volumes":    func(b *approval) { b.VolumeIDs = nil },
		"duplicate volume": func(b *approval) { b.VolumeIDs = []string{a.VolumeIDs[0], a.VolumeIDs[0]} },
		"mutable image":    func(b *approval) { b.Image = "local:latest" },
		"unsafe artifact":  func(b *approval) { b.Artifacts = []string{"../other"} },
	} {
		b := a
		mutate(&b)
		saveCatalog(t, cfg, b)
		if _, err := loadTemplates(cfg); err == nil {
			t.Errorf("accepted %s", name)
		}
	}
	b := a
	saveCatalog(t, cfg, a, b)
	if err := CheckTemplates(t.Context(), cfg, e); err == nil {
		t.Fatal("accepted duplicate approval")
	}
	b.Version = "2"
	b.ProjectID = "another"
	saveCatalog(t, cfg, a, b)
	if _, err := loadTemplates(cfg); err == nil {
		t.Fatal("shared a volume across projects")
	}
	saveCatalog(t, cfg, a)
	if err := os.Chmod(cfg.TemplatesFile, 0660); err != nil {
		t.Fatal(err)
	}
	if _, err := loadTemplates(cfg); err == nil {
		t.Fatal("accepted group-writable catalog")
	}
	if err := os.Chmod(cfg.TemplatesFile, 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(cfg.TemplatesFile, link); err != nil {
		t.Fatal(err)
	}
	cfg.TemplatesFile = link
	if _, err := loadTemplates(cfg); err == nil {
		t.Fatal("accepted symlinked catalog")
	}
	cfg.TemplatesFile = filepath.Join(cfg.DataDir, "volumes", a.VolumeIDs[0], "data", "catalog.json")
	saveCatalog(t, cfg, a)
	if _, err := loadTemplates(cfg); err == nil {
		t.Fatal("accepted task-controlled catalog")
	}
}

type blockedTemplateProbe struct {
	*managedEngine
	entered chan struct{}
	release chan struct{}
}

func (e *blockedTemplateProbe) CheckTemplate(ctx context.Context, p runner.Template) error {
	e.entered <- struct{}{}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-e.release:
		return e.managedEngine.CheckTemplate(ctx, p)
	}
}

func TestTemplateAdmissionRaces(t *testing.T) {
	for _, revoke := range []bool{false, true} {
		t.Run(fmt.Sprintf("revoke=%v", revoke), func(t *testing.T) {
			cfg, a, engine := provisionTemplate(t)
			e := &blockedTemplateProbe{engine, make(chan struct{}, 2), make(chan struct{})}
			f := setup(t, cfg, e)
			id := a.VolumeIDs[0]
			account := f.post("credentials", "test-account", fmt.Sprintf(`{"volumeId":%q,"ttlSeconds":600,"name":"device"}`, id), 201)
			dev := *f
			dev.token = field(account, "token")
			responses := make(chan *httptest.ResponseRecorder, 2)
			for range 2 {
				go func() {
					r := httptest.NewRequest("POST", "/v1/template-runs", strings.NewReader(templateBody(id)))
					r.Header.Set("Authorization", "Bearer "+dev.token)
					r.Header.Set("Idempotency-Key", "same-intent")
					w := httptest.NewRecorder()
					dev.h.ServeHTTP(w, r)
					responses <- w
				}()
			}
			for range 2 {
				select {
				case <-e.entered:
				case <-time.After(5 * time.Second):
					close(e.release)
					t.Fatal("probe serialized with a metadata lock")
				}
			}
			if revoke {
				f.post("credentials/"+field(account, "id")+"/revoke", "revoke-pending", "{}", 200)
			}
			close(e.release)
			var op, job string
			for range 2 {
				w := <-responses
				if revoke {
					if w.Code != 401 {
						t.Fatalf("admitted after revocation: %d", w.Code)
					}
					continue
				}
				current := w.Header().Get("X-Operation-Id")
				if current == "" || (op != "" && current != op) {
					t.Fatal("same key produced different operations")
				}
				op = current
				if w.Code == 409 && strings.Contains(w.Body.String(), `"pending"`) {
					continue
				}
				if w.Code != 202 {
					t.Fatalf("unexpected admission: %d", w.Code)
				}
				job = field(w.Body.String(), "id")
			}
			if revoke {
				if e.managed.Load() != 0 {
					t.Fatal("revoked request executed")
				}
				return
			}
			if job == "" || field(dev.post("template-runs", "same-intent", templateBody(id), 202), "id") != job {
				t.Fatal("admission missing or changed on replay")
			}
			dev.wait(job, "succeeded")
			if e.managed.Load() != 1 {
				t.Fatal("duplicate launch")
			}
		})
	}
}

// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func testTemplate() Template {
	return Template{
		TrustDomain: "lab", ProjectID: "example", Image: testImage, Architecture: "arm64",
		PackageManager: "pnpm@10.28.1", LockSHA256: strings.Repeat("a", 64),
		Workdir: ".", TempMB: 64, Command: []string{"pnpm", "run", "build", "--", "$VAR", "arg v"},
		Artifacts: []string{"dist/report.txt"},
	}
}

func TestTemplateValidation(t *testing.T) {
	for name, change := range map[string]func(*Template){
		"mutable tag":                 func(p *Template) { p.Image = "node:24" },
		"missing version":             func(p *Template) { p.PackageManager = "pnpm" },
		"unsupported package manager": func(p *Template) { p.PackageManager = "npm@10.0.1" },
		"unknown architecture":        func(p *Template) { p.Architecture = "other" },
		"unscoped":                    func(p *Template) { p.TrustDomain = "" },
		"wildcard":                    func(p *Template) { p.ProjectID = "*" },
		"bad lock":                    func(p *Template) { p.LockSHA256 = "abcd" },
		"absolute path":               func(p *Template) { p.Workdir = "/tmp" },
		"relative escape":             func(p *Template) { p.Workdir = "app/../home" },
		"node_modules":                func(p *Template) { p.Artifacts = []string{"src/node_modules/pkg"} },
		"store":                       func(p *Template) { p.Artifacts = []string{".pnpm-store/index"} },
		"cache":                       func(p *Template) { p.Workdir = "app/.cache" },
		"nested manifest output":      func(p *Template) { p.Artifacts = []string{"app/package.json"} },
		"lock output":                 func(p *Template) { p.Artifacts = []string{LockFile} },
		"overlap":                     func(p *Template) { p.Artifacts = []string{"folder/x", "folder"} },
		"ambiguous output":            func(p *Template) { p.Artifacts = []string{"x y"} },
		"unbounded memory":            func(p *Template) { p.TempMB = 0 },
		"oversized memory":            func(p *Template) { p.TempMB = 1025 },
		"bad command":                 func(p *Template) { p.Command = nil },
	} {
		p := testTemplate()
		change(&p)
		if p.Validate() == nil {
			t.Errorf("invalid %s accepted", name)
		}
	}
}

func managedFixture(t *testing.T) (*fixture, Template, string) {
	t.Helper()
	f := newFixture(t)
	p := testTemplate()
	output, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f.s.Image, f.s.Command = p.Image, nil
	r := templateRun{p, output}
	f.put("image", `{"Id":"`+p.Image+`","Os":"linux","Architecture":"arm64","Config":{"Labels":{
        "dev.ramulus.sandbox.trust-domain":"lab","dev.ramulus.sandbox.project":"example",
        "dev.ramulus.sandbox.package-manager":"pnpm@10.28.1","dev.ramulus.sandbox.lock-sha256":"`+p.LockSHA256+`"}}}`)
	var inspect map[string]any
	if err := json.Unmarshal([]byte(f.read("inspect")), &inspect); err != nil {
		t.Fatal(err)
	}
	inspect["Image"], inspect["Path"], inspect["Args"] = p.Image, "/bin/sh", r.argv()[1:]
	host := inspect["HostConfig"].(map[string]any)
	host["Tmpfs"] = r.tmpfs()
	host["Mounts"] = []map[string]any{
		{"Type": "bind", "Source": output, "Target": "/output", "BindOptions": map[string]bool{"NonRecursive": true}},
		{"Type": "bind", "Source": f.s.Workspace, "Target": "/source", "ReadOnly": true, "BindOptions": map[string]bool{"NonRecursive": true}},
	}
	inspect["Mounts"] = []map[string]any{
		{"Type": "bind", "Source": f.s.Workspace, "Destination": "/source", "RW": false},
		{"Type": "bind", "Source": output, "Destination": "/output", "RW": true},
	}
	raw, err := json.Marshal(inspect)
	if err != nil {
		t.Fatal(err)
	}
	f.put("inspect", string(raw))
	f.replace("docker", "exit 125", "exit 0")
	f.replace("exit", "125", "0")
	return f, p, output
}

func TestTemplateDockerIsolation(t *testing.T) {
	f, p, out := managedFixture(t)
	if err := f.d.CheckTemplate(t.Context(), p); err != nil {
		t.Fatal(err)
	}
	status, err := f.d.RunTemplate(t.Context(), f.s, p, out)
	if err != nil || status.ExitCode != 0 {
		t.Fatalf("managed run %+v: %v", status, err)
	}
	args := f.args("create")
	for _, want := range []string{
		"--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--entrypoint=/bin/sh", p.Image,
		"COREPACK_ENABLE_NETWORK=0", "COREPACK_ENABLE_PROJECT_SPEC=0", "npm_config_offline=true",
		"type=bind,source=" + f.s.Workspace + ",target=/source,readonly,bind-recursive=disabled",
		"type=bind,source=" + out + ",target=/output,bind-recursive=disabled",
		"/workspace:rw,nosuid,nodev,size=64m,mode=1777",
		"/workspace/node_modules:rw,nosuid,nodev,size=64m,mode=1777",
		"/workspace/.pnpm-store:rw,nosuid,nodev,size=64m,mode=1777,noexec",
		"/workspace/.cache:rw,nosuid,nodev,size=64m,mode=1777,noexec",
	} {
		if !slices.Contains(args, want) {
			t.Errorf("missing %q", want)
		}
	}
	if !slices.Equal(args[len(args)-len(p.Command):], p.Command) {
		t.Error("template argv changed")
	}
	if got := f.args("rm"); got[len(got)-1] != testCID {
		t.Fatal("cleanup target mismatch")
	}
}

func TestTemplateRejectsMountOrImageDrift(t *testing.T) {
	for _, test := range []struct{ name, file, from, to string }{
		{"domain", "image", "lab", "foreign"},
		{"project", "image", "example", "third"},
		{"architecture", "image", "arm64", "amd64"},
		{"image bytes", "image", testImage, "sha256:" + strings.Repeat("b", 64)},
		{"manager", "image", "pnpm@10.28.1", "pnpm@10.28.2"},
		{"lock", "image", strings.Repeat("a", 64), strings.Repeat("e", 64)},
		{"unapproved image", "inspect", testImage, "sha256:" + strings.Repeat("c", 64)},
		{"writable source", "inspect", `"RW":false`, `"RW":true`},
		{"recursive mount", "inspect", `"NonRecursive":true`, `"NonRecursive":false`},
		{"missing cache", "inspect", `"/workspace/.cache":`, `"/workspace/other":`},
		{"unbounded", "inspect", "size=64m", "size=0"},
		{"extra writable path", "inspect", `"Tmpfs":{`, `"Tmpfs":{"/other":"rw",`},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, p, out := managedFixture(t)
			f.replace(test.file, test.from, test.to)
			if _, err := f.d.RunTemplate(context.Background(), f.s, p, out); err == nil {
				t.Fatal("job started without required policy")
			}
			f.notCalled("start")
			if test.file == "image" {
				f.notCalled("create", "rm")
			}
		})
	}
}

func TestTemplateRequiresSeparateOutput(t *testing.T) {
	f, p, out := managedFixture(t)
	if _, err := f.d.RunTemplate(t.Context(), f.s, p, f.s.Workspace); err == nil {
		t.Fatal("self bind")
	}
	child := filepath.Join(f.s.Workspace, "child")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.d.RunTemplate(t.Context(), f.s, p, child); err == nil {
		t.Fatal("nested bind")
	}
	f.s.Command = []string{"different"}
	if _, err := f.d.RunTemplate(t.Context(), f.s, p, out); err == nil {
		t.Fatal("command override")
	}
	f.notCalled("create", "start")
}

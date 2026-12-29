// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestRejectUnsafeSpec(t *testing.T) {
	s := jobSpec(t)
	if err := validate(context.Background(), s); err != nil {
		t.Fatal(err)
	}
	for key, change := range map[string]func(*Spec){
		"bad ID":               func(s *Spec) { s.ID = "job_" + strings.Repeat("A", 32) },
		"short ID":             func(s *Spec) { s.ID = testID[:len(testID)-1] },
		"option as image":      func(s *Spec) { s.Image = "--privileged" },
		"empty command":        func(s *Spec) { s.Command = nil },
		"empty executable":     func(s *Spec) { s.Command = []string{""} },
		"NUL":                  func(s *Spec) { s.Command = []string{"echo", "bad\x00arg"} },
		"invalid UTF-8":        func(s *Spec) { s.Command = []string{"echo", "bad\xffarg"} },
		"unlimited CPUs":       func(s *Spec) { s.CPUs = 0 },
		"unlimited memory":     func(s *Spec) { s.MemoryMB = 0 },
		"unlimited PIDs":       func(s *Spec) { s.Pids = -1 },
		"unlimited output":     func(s *Spec) { s.OutputBytes = 0 },
		"unconfigured network": func(s *Spec) { s.Network = "" },
		"egress":               func(s *Spec) { s.Network = "egress" },
		"host network":         func(s *Spec) { s.Network = "host" },
		"relative path":        func(s *Spec) { s.Workspace = "." },
		"host root":            func(s *Spec) { s.Workspace = "/" },
		"file":                 func(s *Spec) { s.Workspace = filepath.Join(s.Workspace, "input") },
		"missing":              func(s *Spec) { s.Workspace = filepath.Join(s.Workspace, "missing") },
		"parent":               func(s *Spec) { s.Workspace += "/.." },
	} {
		t.Run(key, func(t *testing.T) {
			bad := s
			change(&bad)
			if err := validate(context.Background(), bad); err == nil {
				t.Fatal("unsafe spec accepted")
			}
		})
	}
}

func TestRejectUnsafeWorkspace(t *testing.T) {
	ctx := context.Background()
	for _, suffix := range []string{",target=/other", "\"", "\n"} {
		dir := jobSpec(t).Workspace + suffix
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := validateWorkspace(ctx, dir); err == nil {
			t.Fatalf("accepted mount syntax %q", suffix)
		}
	}
	s := jobSpec(t)
	link := s.Workspace + "-alias"
	if err := os.Symlink(s.Workspace, link); err != nil {
		t.Fatal(err)
	}
	if err := validateWorkspace(ctx, link); err == nil {
		t.Fatal("accepted workspace symlink")
	}
	target := filepath.Join(s.Workspace, "input")
	other := filepath.Join(filepath.Dir(s.Workspace), "other")
	if err := os.Link(target, other); err != nil {
		t.Fatal(err)
	}
	if err := validateWorkspace(ctx, s.Workspace); err == nil {
		t.Fatal("accepted hard link to external file")
	}
	if err := os.Remove(other); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/", filepath.Join(s.Workspace, "link")); err != nil {
		t.Fatal(err)
	}
	if err := validateWorkspace(ctx, s.Workspace); err == nil {
		t.Fatal("accepted nested symlink")
	}
}

func TestCheckFailsClosed(t *testing.T) {
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		if err := (Docker{}).Check(context.Background()); err == nil || !strings.Contains(err.Error(), "non-root") {
			t.Fatalf("root service: %v", err)
		}
		return
	}
	f := newFixture(t)
	ctx := context.Background()
	if err := f.d.Check(ctx); err != nil {
		t.Fatal(err)
	}
	for _, setting := range []string{"MemoryLimit", "SwapLimit", "CpuCfsQuota", "CpuCfsPeriod", "PidsLimit"} {
		f.put("info", strings.Replace(engineInfo, setting, "Unavailable", 1))
		if err := f.d.Check(ctx); err == nil {
			t.Errorf("missing %s accepted", setting)
		}
	}
	for _, bad := range []string{"invalid", strings.Replace(engineInfo, "linux", "windows", 1), strings.Replace(engineInfo, "builtin", "unconfined", 1), strings.Replace(engineInfo, "seccomp", "rootless", 1)} {
		f.put("info", bad)
		if err := f.d.Check(ctx); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	f.put("info", engineInfo)
	f.put("endpoint", "ssh://remote")
	if _, err := f.d.Run(ctx, f.s); err == nil {
		t.Fatal("remote Docker context accepted")
	}
	if err := f.d.Cleanup(ctx, testID); err == nil {
		t.Fatal("remote cleanup accepted")
	}
	f.notCalled("create", "start", "ls", "rm")
}

func TestCheckImage(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	if err := f.d.CheckImage(ctx, "--help"); err == nil {
		t.Fatal("accepted option as image reference")
	}
	f.put("info", "{}")
	if err := f.d.CheckImage(ctx, f.s.Image); err == nil {
		t.Fatal("accepted daemon without isolation controls")
	}
	f.notCalled("image")
	f.put("info", engineInfo)
	if err := f.d.CheckImage(ctx, f.s.Image); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(f.args("image"), " "); got != "image inspect --format {{json .}} -- alpine:3.22" {
		t.Fatalf("unexpected local image check %q", got)
	}
	f.replace("image", "null", `{"/extra":{}}`)
	if err := f.d.CheckImage(ctx, f.s.Image); err == nil {
		t.Fatal("accepted image-declared writable volumes")
	}
	f.put("image.fail", "")
	if _, err := f.d.Run(ctx, f.s); err == nil {
		t.Fatal("ran without a preloaded image")
	}
	f.notCalled("create", "start", "rm")
}

func TestRunFailsClosedBeforeStart(t *testing.T) {
	for _, test := range []struct{ name, file, old, new string }{
		{"resource discarded", "inspect", `"Memory":134217728`, `"Memory":0`},
		{"recursive bind", "inspect", `"NonRecursive":true`, `"NonRecursive":false`},
		{"other bind source", "inspect", `"Source":`, `"Source":"/","ignored":`},
		{"network changed", "inspect", `"none"`, `"host"`},
		{"host IPC", "inspect", `"IpcMode":"private"`, `"IpcMode":"host"`},
		{"root filesystem writable", "inspect", `"ReadonlyRootfs":true`, `"ReadonlyRootfs":false`},
		{"capability dropped incorrectly", "inspect", `"ALL"`, `"CHOWN"`},
		{"image volume", "inspect", `"WorkingDir"`, `"Volumes":{"/data":{}},"WorkingDir"`},
		{"user changed", "inspect", user(), "0:0"},
		{"image entrypoint", "inspect", "printf", "sh"},
		{"malformed container ID", "id", testCID, "--help"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFixture(t)
			f.replace(test.file, test.old, test.new)
			if r, err := f.d.Run(context.Background(), f.s); err == nil || r.ExitCode != -1 {
				t.Fatalf("result=%+v err=%v", r, err)
			}
			f.notCalled("start")
			if args := f.args("rm"); args[len(args)-1] != testCID {
				t.Fatal("wrong cleanup target")
			}
		})
	}
}

func TestRecoverAfterLostCreateResponse(t *testing.T) {
	for _, conflict := range []bool{true, false} {
		f := newFixture(t)
		f.put("lost", "")
		if conflict {
			f.replace("listing", "@attempt@", strings.Repeat("f", 32))
		}
		if _, err := f.d.Run(context.Background(), f.s); err == nil {
			t.Fatal("lost response reported as success")
		}
		f.notCalled("start")
		if conflict {
			f.notCalled("stop", "rm")
		} else if args := f.args("rm"); args[len(args)-1] != testCID {
			t.Fatal("wrong cleanup target")
		}
	}
}

func TestExitAndCleanupErrors(t *testing.T) {
	f := newFixture(t)
	f.put("exit", `{"Status":"running","ExitCode":125}`)
	if r, err := f.d.Run(context.Background(), f.s); err == nil || r.ExitCode != -1 {
		t.Fatalf("unconfirmed exit: %+v err=%v", r, err)
	}
	f = newFixture(t)
	f.put("rm.fail", "")
	if r, err := f.d.Run(context.Background(), f.s); err == nil || r.ExitCode != 125 {
		t.Fatalf("lost cleanup error: %+v err=%v", r, err)
	}
}

func TestCleanupAndExecRequireOwnership(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	if err := f.d.Cleanup(ctx, "--all"); err == nil {
		t.Fatal("accepted bad ID")
	}
	f.notCalled("context")
	f.replace("listing", "|"+testID+"|", "|foreign|")
	if err := f.d.Cleanup(ctx, testID); err == nil {
		t.Fatal("removed foreign container")
	}
	if err := f.d.Exec(ctx, testID, f.s.Command, nil, nil, nil); err == nil {
		t.Fatal("entered foreign container")
	}
	f.notCalled("stop", "rm", "exec")
	f.put("ls.fail", "")
	if err := f.d.Cleanup(ctx, testID); err == nil {
		t.Fatal("treated daemon failure as absence")
	}
	f.notCalled("stop", "rm")
}

func TestCleanupIsIdempotent(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.replace("listing", "running", "exited")
	if err := f.d.Exec(ctx, testID, f.s.Command, nil, nil, nil); err == nil {
		t.Fatal("entered stopped job")
	}
	f.put("lost-remove", "")
	if err := f.d.Cleanup(ctx, testID); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(f.dir, "rm.args")); err != nil {
		t.Fatal(err)
	}
	if err := f.d.Cleanup(ctx, testID); err != nil {
		t.Fatal(err)
	}
	f.notCalled("stop", "rm", "exec")
}

func TestTransientRemoveFailure(t *testing.T) {
	f := newFixture(t)
	f.put("transient", "")
	if err := f.d.Cleanup(context.Background(), testID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(f.dir, "removed")); err != nil {
		t.Fatal(err)
	}
}

func TestCaptureDrainsBothStreams(t *testing.T) {
	c := capture{remaining: 8}
	stdout, stderr := c.writers()
	if n, err := io.WriteString(stdout, "12345678"); n != 8 || err != nil || c.truncated {
		t.Fatal("truncated exact output")
	}
	var wg sync.WaitGroup
	for _, w := range []io.Writer{stdout, stderr} {
		wg.Add(1)
		go func(w io.Writer) {
			defer wg.Done()
			buf := make([]byte, 65536)
			for i := 0; i < 64; i++ {
				if n, err := w.Write(buf); err != nil || n != len(buf) {
					t.Errorf("short write %d: %v", n, err)
					return
				}
			}
		}(w)
	}
	wg.Wait()
	if !c.truncated || c.stdout.String() != "12345678" || c.stderr.Len() != 0 {
		t.Fatal("output budget not respected")
	}
}

func TestCanceledRunDoesNotCreate(t *testing.T) {
	f := newFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := f.d.Run(ctx, f.s); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled run: %v", err)
	}
	f.notCalled("context", "create", "start", "rm")
}

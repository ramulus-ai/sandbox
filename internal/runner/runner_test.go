// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	testID     = "job_123456789abcdef0123456789abcdef0"
	testCID    = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	testImage  = "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	engineInfo = `{"OSType":"linux","MemoryLimit":true,"SwapLimit":true,"CpuCfsPeriod":true,"CpuCfsQuota":true,"PidsLimit":true,"SecurityOptions":["name=seccomp,profile=builtin"]}`
)

func jobSpec(t *testing.T) Spec {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "private job")
	if err = os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "input"), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	return Spec{
		ID: testID, Image: "alpine:3.22", Workspace: dir, Network: "none",
		Command: []string{"printf", "%s", "--privileged", "", "a b", "$HOME", "*"},
		CPUs:    2, MemoryMB: 128, Pids: 32, OutputBytes: 64,
	}
}

// A test-only executable exercises os/exec, cancellation and both pipes. It
// records argv verbatim and never evaluates any of the job arguments.
const fakeCLI = `#!/bin/sh
set -eu
cd "${0%/*}"
op=$1
if [ "$op" = container ]; then op=$2; fi
if [ "$op" = inspect ] && [ "$4" = '{{json .State}}' ]; then op=exit; fi
printf '%s\0' "$@" > "$op.args"
if [ "$op" = context ]; then cat endpoint; exit; fi
[ "$DOCKER_HOST" = 'unix:///test.sock' ] && [ -d "$DOCKER_CONFIG" ] && [ "$DOCKER_CONFIG" = "$HOME" ] || exit 90
[ -z "${DOCKER_CONTEXT:-}" ] && [ -z "${SERVICE_SECRET:-}" ] || exit 91
if [ -e "$op.fail" ]; then exit 92; fi
case "$op" in
info) cat info ;;
image) cat image ;;
create)
  for arg do
    case "$arg" in dev.ramulus.sandbox.attempt=*) echo "${arg#*=}" > attempt ;; esac
  done
  if [ -e delayed ]; then sleep 0.2; touch registered; fi
  if [ -e lost ]; then exit 1; fi
  cat id ;;
inspect) sed "s/@attempt@/$(cat attempt)/g" inspect ;;
start)
  printf passed
  printf message >&2
  if [ -e block ]; then exec sleep 20; fi
  exit 125 ;;
exit) cat exit ;;
ls)
  if [ -e removed ]; then exit 0; fi
  if [ -e delayed ] && [ ! -e registered ]; then exit 0; fi
  if [ "$4" = --quiet ]; then cat id; exit; fi
  sed "s/@attempt@/$(cat attempt)/g" listing ;;
stop) exit 1 ;;
rm)
  if [ -e transient ] && [ ! -e retried ]; then touch retried; exit 1; fi
  touch removed
  if [ -e lost-remove ]; then exit 1; fi ;;
exec)
  if [ -e no-input ]; then exit 0; fi
  cat
  printf diagnostic >&2 ;;
*) exit 93 ;;
esac
`

type fixture struct {
	*testing.T
	dir string
	d   Docker
	s   Spec
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		t.Skip("Docker jobs require a non-root service user and group")
	}
	f := &fixture{T: t, dir: t.TempDir(), s: jobSpec(t)}
	f.d = Docker{Binary: filepath.Join(f.dir, "docker")}
	t.Setenv("DOCKER_CONTEXT", "service-context")
	t.Setenv("SERVICE_SECRET", "do not pass through")
	f.put("docker", fakeCLI)
	f.put("endpoint", "unix:///test.sock\n")
	f.put("info", engineInfo)
	f.put("image", `{"Id":"`+testImage+`","Os":"linux","Config":{"Volumes":null}}`)
	f.put("id", testCID+"\n")
	f.put("attempt", strings.Repeat("a", 32))
	f.put("exit", `{"Status":"exited","ExitCode":125}`)
	f.put("listing", testCID+"|"+name(testID)+"|"+testID+"|@attempt@|running\n")
	workspace, _ := json.Marshal(f.s.Workspace)
	args, _ := json.Marshal(f.s.Command[1:])
	f.put("inspect", fmt.Sprintf(`{
		"Id":%q,"Name":%q,"State":{"Status":"created"},"Path":"printf","Args":%s,
		"Config":{"User":%q,"WorkingDir":"/workspace","Labels":{%q:%q,%q:"@attempt@"}},
		"HostConfig":{"Memory":134217728,"MemorySwap":134217728,"NanoCpus":2000000000,"PidsLimit":32,
			"NetworkMode":"none","ReadonlyRootfs":true,"LogConfig":{"Type":"none"},
			"IpcMode":"private","CgroupnsMode":"private",
			"Mounts":[{"Type":"bind","Source":%s,"Target":"/workspace","BindOptions":{"NonRecursive":true}}],
			"CapDrop":["ALL"],"SecurityOpt":["no-new-privileges=true"]},
		"Mounts":[{"Type":"bind","Source":%s,"Destination":"/workspace","RW":true}]
	}`, testCID, "/"+name(testID), args, user(), jobLabel, testID, attemptLabel, workspace, workspace))
	return f
}

func (f *fixture) put(file, data string) {
	f.Helper()
	if err := os.WriteFile(filepath.Join(f.dir, file), []byte(data), 0700); err != nil {
		f.Fatal(err)
	}
}

func (f *fixture) read(file string) string {
	f.Helper()
	b, err := os.ReadFile(filepath.Join(f.dir, file))
	if err != nil {
		f.Fatal(err)
	}
	return string(b)
}

func (f *fixture) replace(file, from, to string) {
	f.Helper()
	old := f.read(file)
	if !strings.Contains(old, from) {
		f.Fatalf("missing %s in fixture %s", from, file)
	}
	f.put(file, strings.Replace(old, from, to, 1))
}

func (f *fixture) args(op string) []string {
	f.Helper()
	return strings.Split(strings.TrimSuffix(f.read(op+".args"), "\x00"), "\x00")
}

func (f *fixture) notCalled(ops ...string) {
	f.Helper()
	for _, op := range ops {
		if _, err := os.Stat(filepath.Join(f.dir, op+".args")); !errors.Is(err, os.ErrNotExist) {
			f.Fatalf("unexpected %s invocation or stat error: %v", op, err)
		}
	}
}

func TestRun(t *testing.T) {
	f := newFixture(t)
	result, err := f.d.Run(context.Background(), f.s)
	if err != nil || result != (Result{Stdout: "passed", Stderr: "message", ExitCode: 125}) {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	args := f.args("create")
	for _, flag := range []string{"--network=none", "--cap-drop=ALL", "--read-only", "--init", "--no-healthcheck",
		"--security-opt=no-new-privileges=true", "--pull=never", "--log-driver=none", "--entrypoint=printf",
		"--cgroupns=private", "--ipc=private", "--restart=no", "--ulimit=core=0:0", jobLabel + "=" + testID} {
		if !slices.Contains(args, flag) {
			t.Errorf("missing %q in %q", flag, args)
		}
	}
	for flag, want := range map[string]string{
		"--name": name(testID), "--user": fmt.Sprintf("%d:%d", os.Geteuid(), os.Getegid()),
		"--memory": "128m", "--memory-swap": "128m", "--pids-limit": "32", "--cpus": "2",
		"--mount":   "type=bind,source=" + f.s.Workspace + ",target=/workspace,bind-recursive=disabled",
		"--workdir": "/workspace",
	} {
		i := slices.Index(args, flag)
		if i < 0 || i+1 >= len(args) || args[i+1] != want {
			t.Errorf("missing %s %q in %q", flag, want, args)
		}
	}
	i := slices.Index(args, "--")
	if i < 0 || !slices.Equal(args[i+1:], append([]string{testImage}, f.s.Command[1:]...)) {
		t.Errorf("image or argv changed: %q", args)
	}
	if !slices.Equal(f.args("start"), []string{"container", "start", "--attach", testCID}) ||
		!slices.Equal(f.args("rm"), []string{"container", "rm", "--force", "--volumes", testCID}) {
		t.Fatal("start and removal must target the immutable ID")
	}
	if _, err = os.Stat(filepath.Join(f.s.Workspace, "input")); err != nil {
		t.Fatal(err)
	}
}

func TestCombinedOutputLimit(t *testing.T) {
	f := newFixture(t)
	f.s.OutputBytes = 7
	r, err := f.d.Run(context.Background(), f.s)
	if err != nil || !r.Truncated || len(r.Stdout)+len(r.Stderr) != 7 || r.ExitCode != 125 {
		t.Fatalf("result=%+v err=%v", r, err)
	}
}

func TestDeadlineForcesRemovalEvenWhenStopFails(t *testing.T) {
	f := newFixture(t)
	f.put("block", "")
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	r, err := f.d.Run(ctx, f.s)
	if !errors.Is(err, context.DeadlineExceeded) || r.ExitCode != -1 || r.Stdout != "passed" {
		t.Fatalf("result=%+v err=%v", r, err)
	}
	if !slices.Equal(f.args("stop"), []string{"container", "stop", "--timeout=1", testCID}) ||
		!slices.Equal(f.args("rm"), []string{"container", "rm", "--force", "--volumes", testCID}) {
		t.Fatal("did not stop and force remove the timed out job")
	}
}

func TestExec(t *testing.T) {
	f := newFixture(t)
	var stdout, stderr bytes.Buffer
	err := f.d.Exec(context.Background(), testID, f.s.Command, strings.NewReader("streamed input"), &stdout, &stderr)
	if err != nil || stdout.String() != "streamed input" || stderr.String() != "diagnostic" {
		t.Fatalf("exec: %v stdout=%q stderr=%q", err, stdout.String(), stderr.String())
	}
	want := append([]string{"container", "exec", "--interactive", "--user", user(), "--workdir", "/workspace", "--", testCID}, f.s.Command...)
	if !slices.Equal(f.args("exec"), want) {
		t.Fatalf("exec=%q", f.args("exec"))
	}
	f.notCalled("rm", "stop", "start")
}

func TestExecDoesNotWaitForPipeAfterExit(t *testing.T) {
	f := newFixture(t)
	f.put("no-input", "")
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	done := make(chan error, 1)
	go func() {
		done <- f.d.Exec(context.Background(), testID, f.s.Command, r, nil, nil)
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("exec blocked on stdin after process exit")
	}
}

func TestCancelDuringCreate(t *testing.T) {
	f := newFixture(t)
	f.put("delayed", "")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := f.d.Run(ctx, f.s)
		done <- err
	}()
	for {
		if _, err := os.Stat(filepath.Join(f.dir, "create.args")); err == nil {
			cancel()
			break
		}
		select {
		case err := <-done:
			t.Fatalf("create did not start: %v", err)
		case <-ctx.Done():
			t.Fatal("create did not start in time")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled create: %v", err)
	}
	f.notCalled("start")
	if args := f.args("rm"); args[len(args)-1] != testCID {
		t.Fatal("created job was not removed")
	}
}

// SPDX-License-Identifier: Apache-2.0

// Package conformance exercises a built server exclusively through the public
// interface. Set SANDBOXD_TEST_BIN on a dedicated Linux Docker test machine.
package conformance

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

func require(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type instance struct {
	*sdk.Client
	url string
	cmd *exec.Cmd
}

func launch(t *testing.T, data, backup, key string) instance {
	t.Helper()
	return launchWith(t, data, backup, key, os.Stderr)
}

func launchWith(t *testing.T, data, backup, key string, log *os.File, flags ...string) instance {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require(t, err)
	addr := listener.Addr().String()
	require(t, listener.Close())
	cmd := exec.Command(os.Getenv("SANDBOXD_TEST_BIN"), "-listen", addr, "-data", data, "-backup-dir", backup, "-key-file", key)
	cmd.Args = append(cmd.Args, flags...)
	cmd.Stderr = log
	require(t, cmd.Start())
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	})
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); {
		time.Sleep(50 * time.Millisecond)
		b, err := os.ReadFile(filepath.Join(data, "admin.token"))
		if err != nil {
			continue
		}
		url := "http://" + addr
		c, err := sdk.New(url, string(b))
		require(t, err)
		if c.Health(t.Context()) == nil {
			return instance{c, url, cmd}
		}
	}
	t.Fatal("server did not become healthy")
	return instance{}
}

func TestDockerRecovery(t *testing.T) {
	if os.Getenv("SANDBOXD_TEST_BIN") == "" {
		t.Skip("set SANDBOXD_TEST_BIN for the live Linux test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	root := t.TempDir()
	data, backup := filepath.Join(root, "data"), t.TempDir()
	a := launch(t, data, backup, "")
	info, err := a.Info(ctx)
	require(t, err)
	if !info.RunnerReady || !info.BackupConfigured {
		t.Fatal("check Docker, image and backup mount")
	}
	first, err := a.CreateVolume(ctx, sdk.NewKey(), "example")
	require(t, err)
	v := first.Value.ID
	_, err = a.UploadFile(ctx, sdk.NewKey(), v, "src/note", strings.NewReader("unsaved changes"))
	require(t, err)
	grant, err := a.CreateCredential(ctx, sdk.NewKey(), sdk.CredentialRequest{Name: "laptop", TTLSeconds: 600, VolumeID: v})
	require(t, err)
	c, err := sdk.New(a.url, grant.Value.Token)
	require(t, err)
	key := sdk.NewKey()
	request := sdk.JobRequest{VolumeID: v, Command: []string{"sh", "-ec", `
  test "$(id -u)" != 0
  test ! -e /var/run/docker.sock
  test ! -e /workspace/../admin.token
  test ! -e /sys/class/net/eth0
  test -z "${SANDBOX_TOKEN:-}"
  grep -Eq '^NoNewPrivs:[[:space:]]+1' /proc/self/status
  grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status
  grep -Eq ' / [^ ]+ ro[, ]' /proc/mounts
  test "$(cat /sys/fs/cgroup/memory.max)" = 268435456
  test "$(cat /sys/fs/cgroup/pids.max)" = 128
  cat src/note >> result
  cat result
 `}}
	start := time.Now()
	run, err := c.StartJob(ctx, key, request)
	require(t, err)
	replay, err := c.StartJob(ctx, key, request)
	require(t, err)
	if replay.Value.ID != run.Value.ID {
		t.Fatal("replayed job")
	}
	result, err := a.WaitJob(ctx, run.Value.ID)
	require(t, err)
	if result.State != "succeeded" || result.Stdout != "unsaved changes" || !result.Cleanup {
		t.Fatalf("unexpected isolated result %+v", result)
	}
	t.Logf("isolated job and reconnect %v", time.Since(start))
	_, err = a.StopVolume(ctx, sdk.NewKey(), v)
	require(t, err)
	snap, err := a.CreateSnapshot(ctx, sdk.NewKey(), v)
	require(t, err)
	var export bytes.Buffer
	require(t, a.ExportVolume(ctx, v, &export))
	_, err = a.RevokeCredential(ctx, sdk.NewKey(), grant.Value.ID)
	require(t, err)
	if _, err = c.GetVolume(ctx, v); err == nil {
		t.Fatal("revocation not enforced")
	}
	timed, err := a.StartJob(ctx, sdk.NewKey(), sdk.JobRequest{Command: []string{"sleep", "25"}, TimeoutSeconds: 2})
	require(t, err)
	timeout, err := a.WaitJob(ctx, timed.Value.ID)
	require(t, err)
	if timeout.State != "timed_out" || !timeout.Cleanup {
		t.Fatalf("timeout %+v", timeout)
	}
	hold, err := a.StartJob(ctx, sdk.NewKey(), sdk.JobRequest{Command: []string{"sleep", "45"}, VolumeID: v})
	require(t, err)
	anonymous, err := sdk.New(a.url, "")
	require(t, err)
	challenge, err := anonymous.StartPairing(ctx)
	require(t, err)
	pending, err := anonymous.PollPairing(ctx, challenge)
	require(t, err)
	if pending != nil {
		t.Fatal("approved before confirmation")
	}
	_, err = a.ApprovePairing(ctx, sdk.NewKey(), challenge.Code, sdk.CredentialRequest{Name: "paired", TTLSeconds: 600, VolumeID: v})
	require(t, err)
	pair, err := anonymous.PollPairing(ctx, challenge)
	require(t, err)
	if pair == nil || pair.Token == "" {
		t.Fatal("pairing failed")
	}
	if _, err = anonymous.PollPairing(ctx, challenge); err == nil {
		t.Fatal("pairing secret disclosed twice")
	}
	second, err := sdk.New(a.url, pair.Token)
	require(t, err)
	shellKey := sdk.NewKey()
	for range 2 {
		_, err = second.SendTerminal(ctx, shellKey, hold.Value.ID, "value='reconnected'; echo first\n")
		require(t, err)
	}
	read := func(client *sdk.Client, cursor int64, want string) int64 {
		t.Helper()
		for i := 0; i < 75; i++ {
			out, err := client.ReadTerminal(ctx, hold.Value.ID, cursor)
			require(t, err)
			if len(out.Data) > 0 {
				if string(out.Data) != want+"\n" || out.Closed || out.Truncated {
					t.Fatalf("terminal state %+v", out)
				}
				return out.Cursor
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatal("no terminal response")
		return 0
	}
	cursor := read(second, 0, "first")
	_, err = a.SendTerminal(ctx, sdk.NewKey(), hold.Value.ID, "echo \"$value\"\n")
	require(t, err)
	read(a.Client, cursor, "reconnected")
	t.Log("device approved once, input deduplicated, running shell reattached with state")
	// Prove the process was running when the control plane was lost.
	name := "ramulus-sandbox-" + hold.Value.ID
	running := false
	for i := 0; i < 50; i++ {
		out, _ := exec.CommandContext(ctx, "docker", "inspect", "--format", "{{.State.Running}}", name).Output()
		if strings.TrimSpace(string(out)) == "true" {
			running = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !running {
		t.Fatal("crash test failed to reach a live container")
	}
	require(t, a.cmd.Process.Kill())
	a.cmd.Wait()
	a = launch(t, data, backup, "")
	recovered, err := a.GetJob(ctx, hold.Value.ID)
	require(t, err)
	if recovered.State != "interrupted" || !recovered.Cleanup {
		t.Fatalf("old task not fenced %+v", recovered)
	}
	revoked, _ := sdk.New(a.url, grant.Value.Token)
	if _, err := revoked.Info(ctx); err == nil {
		t.Fatal("revocation lost on restart")
	}
	for _, j := range []sdk.Job{hold.Value, timed.Value, run.Value} {
		out, err := exec.CommandContext(ctx, "docker", "ps", "-aq", "--filter", fmt.Sprintf("label=dev.ramulus.sandbox.job=%s", j.ID)).Output()
		require(t, err)
		if len(bytes.TrimSpace(out)) > 0 {
			t.Error("container leak")
		}
	}
	dirs, err := os.ReadDir(filepath.Join(data, "volumes"))
	require(t, err)
	if len(dirs) != 1 || dirs[0].Name() != v {
		t.Fatal("disposable volume leaked")
	}
	require(t, a.cmd.Process.Signal(os.Interrupt))
	require(t, a.cmd.Wait())
	b := launch(t, filepath.Join(root, "fresh"), backup, filepath.Join(data, "recovery.key"))
	copied, err := b.ImportVolume(ctx, sdk.NewKey(), "migrated", &export)
	require(t, err)
	restored, err := b.RestoreSnapshot(ctx, sdk.NewKey(), snap.Value.ID, "from backup")
	require(t, err)
	for _, copyID := range []string{copied.Value.ID, restored.Value.ID} {
		var buf bytes.Buffer
		require(t, b.DownloadFile(ctx, copyID, "result", &buf))
		if buf.String() != "unsaved changes" {
			t.Fatal("restored file mismatch")
		}
	}
	t.Log("confirmed deadline cleanup, crash recovery, revocation, fresh state import and independent snapshot restore")
}

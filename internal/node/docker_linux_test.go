// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Requires a dedicated Linux VM. Use a fresh synthetic mTLS node and private
// journal for each run. No image pulls, published ports or host mounts.
func TestLinuxDockerNode(t *testing.T) {
	if os.Getenv("SANDBOX_TEST_NODE") != "1" {
		t.Skip("requires explicit SANDBOX_TEST_NODE=1 on a dedicated Linux Docker host")
	}
	out, err := exec.CommandContext(t.Context(), "docker", "image", "inspect", "--format", "{{.Id}}", "alpine:3.22").Output()
	if err != nil {
		t.Fatal("preload alpine:3.22")
	}
	image := strings.TrimSpace(string(out))
	for _, tc := range []struct{ outcome, script string }{
		{"succeeded", `test "$#" -eq 3 && test "$1" = 'line
break' && test -z "$2" && test "$3" = '$HOME * ☃' &&
        test "$(id -u)" = 65534 && test "$PWD" = /workspace && test ! -e /var/run/docker.sock &&
        test ! -e /sys/class/net/eth0 && test ! -w / && echo ok > result && test -f result &&
        grep -q ' /workspace tmpfs ' /proc/mounts && grep -q 'nr_inodes=8192' /proc/mounts`},
		{"failed", "exit 7"},
		{"canceled", "sleep 45"},
		{"interrupted", "sleep 45"},
		{"timed_out", "sleep 45"},
	} {
		t.Run(tc.outcome, func(t *testing.T) {
			f := newFixture(t)
			f.cfg.Image = image
			f.offer.ImageDigest = image
			f.cmd = []string{"/bin/sh", "-c", tc.script, "job", "line\nbreak", "", "$HOME * ☃"}
			f.refuseRenew = tc.outcome == "interrupted"
			if tc.outcome == "timed_out" {
				f.offer.Timeout = 4
			}
			f.stopOnRenew = tc.outcome == "canceled"
			ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
			defer cancel()
			d, err := localEngine(f.cfg.Socket)
			if err != nil {
				t.Fatal(err)
			}
			defer d.tr.CloseIdleConnections()
			if err = d.Check(ctx, f.cfg); err != nil {
				t.Fatal(err)
			}
			a := f.agent(t, d)
			err = a.poll(ctx)
			if f.refuseRenew {
				if !errors.Is(err, errStale) || f.count("renew") != 1 {
					t.Fatal("lease refusal ignored")
				}
			} else if err != nil {
				t.Fatalf("node lifecycle failed: %v, authorized %d, started %d, finished %d", err, f.count("authorizeStart"), f.count("started"), f.count("finish"))
			}
			if f.count("finish") != 1 || f.count("started") != 1 || a.journal.pending != nil {
				t.Fatal("unsettled job")
			}
			c := <-f.final
			if c.Outcome != tc.outcome {
				t.Fatalf("outcome %s", c.Outcome)
			}
			if c.DurationMS == nil || *c.DurationMS <= 0 {
				t.Fatalf("missing measured duration for acknowledged local run (outcome=%s cleanup_ms=%d)", c.Outcome, c.CleanupMS)
			}
			if tc.outcome == "canceled" && (f.count("renew") == 0 || f.count("heartbeat") < 2) {
				t.Fatal("lease not renewed")
			}
			ids, err := d.Inventory(ctx, f.cfg.NodeID)
			if err != nil || len(ids) != 0 {
				t.Fatal("unconfirmed resource cleanup")
			}
		})
	}
}

// Exercise the actual production entry point. The only killed process is a
// child started by this test. Keep the private journal across that restart.
func TestLinuxDockerNodeProcessLoss(t *testing.T) {
	bin := os.Getenv("SANDBOX_NODE_BIN")
	if os.Getenv("SANDBOX_TEST_NODE") != "1" || bin == "" {
		t.Skip("requires explicit isolated Docker test and SANDBOX_NODE_BIN")
	}
	out, err := exec.CommandContext(t.Context(), "docker", "image", "inspect", "--format", "{{.Id}}", "alpine:3.22").Output()
	if err != nil {
		t.Fatal("preload alpine:3.22")
	}
	f := newFixture(t)
	f.cfg.Image = strings.TrimSpace(string(out))
	f.offer.ImageDigest = f.cfg.Image
	f.cmd = []string{"/bin/sh", "-c", "sleep 45", "synthetic-command"}
	c := f.cfg
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	d, err := localEngine(c.Socket)
	if err != nil {
		t.Fatal(err)
	}
	defer d.tr.CloseIdleConnections()
	launch := func() *exec.Cmd {
		cmd := exec.CommandContext(ctx, bin, "-node-id", c.NodeID, "-scheduler", c.Scheduler, "-state-dir", c.StateDir,
			"-ca", c.CA, "-cert", c.Cert, "-key", c.Key, "-image", c.Image, "-max-memory-mb", "256")
		cmd.Stderr = io.Discard
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if cmd.ProcessState == nil {
				cmd.Process.Kill()
				cmd.Wait()
			}
		})
		return cmd
	}
	until := func(test func() bool) {
		t.Helper()
		for !test() {
			select {
			case <-ctx.Done():
				t.Fatal("node did not reconcile")
			case <-time.After(40 * time.Millisecond):
			}
		}
	}
	// On an assertion failure reclaim only this node's journaled guest.
	t.Cleanup(func() {
		path := filepath.Join(c.StateDir, receiptName(f.offer.AttemptID))
		data, err := os.ReadFile(path)
		if err != nil {
			return
		}
		var rec receipt
		var e Job
		if json.Unmarshal(data, &rec) != nil || json.Unmarshal(rec.Data, &e) != nil || !e.valid(c.NodeID) {
			t.Error("invalid receipt")
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err = d.Remove(cleanup, e); err != nil {
			t.Error(err)
		}
	})
	first := launch()
	until(func() bool { return f.count("started") == 1 })
	e := journalEntry(t, c, f.offer.AttemptID)
	if e.Phase != launched {
		t.Fatal("start not recorded")
	}
	x, err := d.inspect(ctx, e)
	if err != nil || x.State.Status != "running" || strings.Contains(strings.Join(x.Args, " "), "synthetic-command") {
		t.Fatal("unexpected runtime metadata")
	}
	if first.Process.Kill() != nil || first.Wait() == nil {
		t.Fatal("failed to interrupt child")
	}
	// No node is polling. The guest must still stop on control stream loss.
	until(func() bool {
		x, err := d.inspect(ctx, e)
		return err == nil && x.State.Status == "exited"
	})
	if time.Until(e.LeaseUntil) < time.Second {
		t.Fatal("guest exceeded lease")
	}
	second := launch()
	until(func() bool { return f.count("finish") == 1 })
	until(func() bool { return journalEntry(t, c, e.AttemptID).Phase == settled })
	if second.Process.Signal(syscall.SIGTERM) != nil || second.Wait() != nil {
		t.Fatal("node shutdown failed")
	}
	if f.count("started") != 1 || f.count("authorizeStart") != 1 || (<-f.final).Outcome != "interrupted" {
		t.Fatal("replayed or misreported an interrupted attempt")
	}
	if ids, err := d.Inventory(ctx, c.NodeID); err != nil || len(ids) != 0 {
		t.Fatal("cleanup not confirmed")
	}
}

// Hold the response to the only launch report until a separate engine
// inventory confirms the guest is already gone. A matched reply may still
// attest the measured timeout. A lost reply must keep usage unknown.
func TestLinuxDockerLateStartReply(t *testing.T) {
	if os.Getenv("SANDBOX_TEST_NODE") != "1" {
		t.Skip("requires a dedicated Linux Docker host")
	}
	out, err := exec.CommandContext(t.Context(), "docker", "image", "inspect", "--format", "{{.Id}}", "alpine:3.22").Output()
	if err != nil {
		t.Fatal("preload alpine:3.22")
	}
	for _, mode := range []string{"delayed", "lost"} {
		t.Run(mode, func(t *testing.T) {
			f := newFixture(t)
			f.cfg.Image = strings.TrimSpace(string(out))
			f.offer.ImageDigest = f.cfg.Image
			f.offer.Timeout = 3
			f.cmd = []string{"sleep", "6"}
			if mode == "lost" {
				f.drop = "started"
			}
			d, err := localEngine(f.cfg.Socket)
			if err != nil {
				t.Fatal(err)
			}
			defer d.tr.CloseIdleConnections()
			observer, err := localEngine(f.cfg.Socket)
			if err != nil {
				t.Fatal(err)
			}
			defer observer.tr.CloseIdleConnections()
			f.beforeStartedReply = func(ctx context.Context) {
				for {
					ids, err := observer.Inventory(ctx, f.cfg.NodeID)
					if err != nil {
						t.Error("could not confirm removal before reply")
						return
					}
					if len(ids) == 0 {
						return
					}
					select {
					case <-ctx.Done():
						t.Error("launch report ended before local cleanup")
						return
					case <-time.After(20 * time.Millisecond):
					}
				}
			}
			ctx, stop := context.WithTimeout(t.Context(), 12*time.Second)
			defer stop()
			a := f.agent(t, d)
			err = a.poll(ctx)
			if (mode == "lost" && !errors.Is(err, errControl)) || (mode == "delayed" && err != nil) {
				t.Fatalf("unexpected launch result %v", err)
			}
			e := journalEntry(t, f.cfg, f.offer.AttemptID)
			if e.Phase != settled || e.Completion == nil || e.Completion.Outcome != "timed_out" ||
				!time.Now().Before(e.StopAt) || !e.StopAt.Equal(e.LeaseUntil) || f.count("started") != 1 || f.count("authorizeStart") != 1 || f.count("finish") != 1 {
				t.Fatal("launch or cleanup was repeated, late or unconfirmed")
			}
			c := e.Completion
			if mode == "lost" && c.DurationMS != nil || mode == "delayed" && (c.DurationMS == nil || *c.DurationMS <= 0 || *c.DurationMS > 3000) {
				t.Fatal("unexpected measured usage")
			}
			t.Logf("acknowledged=%v measured=%v cleanup_ms=%d remaining_ms=%d", mode == "delayed", c.DurationMS != nil, c.CleanupMS, time.Until(e.StopAt).Milliseconds())
		})
	}
}

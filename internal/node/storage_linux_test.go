// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux && sandbox_storage

package node

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Start both production binaries separately. The test scheduler will only
// accept finish after a successful independent check with the current CAS head.
func TestLinuxDockerNodeStorage(t *testing.T) {
	bin, verifier := os.Getenv("SANDBOX_NODE_BIN"), os.Getenv("SANDBOX_STORE_BIN")
	if os.Getenv("SANDBOX_TEST_NODE") != "1" || bin == "" || verifier == "" {
		t.Skip("requires isolated Docker, SANDBOX_TEST_NODE=1 and both node and verifier binaries")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "docker", "image", "inspect", "--format", "{{.Id}}", "alpine:3.22").Output()
	if err != nil {
		t.Fatal("preload alpine:3.22")
	}
	f := newFixture(t)
	f.cfg.Image = strings.TrimSpace(string(out))
	f.offer.ImageDigest = f.cfg.Image
	f.cfg.volumeProject = f.offer.ProjectID
	c := f.cfg
	root := filepath.Join(filepath.Dir(c.StateDir), "store")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	store := func(action string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, verifier, append([]string{action, "-root", root, "-node-id", c.NodeID,
			"-project-id", c.volumeProject, "-location", "local"}, args...)...)
		cmd.Stderr = os.Stderr
		return cmd
	}
	if err := store("init").Run(); err != nil {
		t.Fatal(err)
	}
	d, err := localEngine(c.Socket)
	if err != nil {
		t.Fatal(err)
	}
	defer d.tr.CloseIdleConnections()
	var attempt string
	defer func() {
		// On test failure reclaim only our own recorded resources.
		if !t.Failed() || attempt == "" {
			return
		}
		if _, err := os.Stat(filepath.Join(c.StateDir, receiptName(attempt))); err != nil {
			return
		}
		e := journalEntry(t, c, attempt)
		cleanup, done := context.WithTimeout(context.Background(), 15*time.Second)
		defer done()
		if !e.valid(c.NodeID) {
			t.Error("invalid cleanup identity")
		} else if _, err := d.Remove(cleanup, e); err != nil || d.removeScratch(cleanup, e) != nil {
			t.Error("test cleanup failed")
		}
	}()
	launch := func() *exec.Cmd {
		cmd := exec.CommandContext(ctx, bin, "-node-id", c.NodeID, "-scheduler", c.Scheduler,
			"-state-dir", c.StateDir, "-ca", c.CA, "-cert", c.Cert, "-key", c.Key, "-image", c.Image,
			"-store-root", root, "-store-project", c.volumeProject, "-store-location", "local")
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		return cmd
	}
	var child *exec.Cmd
	defer func() {
		if child != nil && child.ProcessState == nil {
			child.Process.Signal(syscall.SIGTERM)
			child.Wait()
		}
	}()
	wait := func(done func() bool) {
		t.Helper()
		deadline := time.Now().Add(12 * time.Second)
		for !done() {
			if time.Now().After(deadline) || ctx.Err() != nil {
				t.Fatalf("storage reconciliation deadline, claims %d starts %d publications %d finishes %d",
					f.count("claim"), f.count("started"), f.count("publishVolume"), f.count("finish"))
			}
			time.Sleep(40 * time.Millisecond)
		}
	}
	waitCleaned := func() Job {
		t.Helper()
		wait(func() bool {
			if _, err := os.Stat(filepath.Join(c.StateDir, receiptName(attempt))); err != nil {
				return false
			}
			return journalEntry(t, c, attempt).Phase == cleaned
		})
		return journalEntry(t, c, attempt)
	}
	head := ""
	for i, tc := range []struct{ script, outcome string }{
		{`test "$(id -u)" = 65534 && test "$PWD" = /workspace &&
		 test ! -e /var/run/docker.sock && test ! -e /sys/class/net/eth0 && test ! -w / &&
		 grep -q ' /workspace tmpfs ' /proc/mounts && grep -q 'nr_inodes=8192' /proc/mounts &&
		 mkdir tree && echo first > tree/data && chmod 700 tree/data`, "succeeded"},
		{`test "$(cat tree/data)" = first && test "$(stat -c '%u:%g:%a' tree/data)" = 65534:65534:700 &&
		 echo second > tree/data`, "succeeded"},
		{`test "$(cat tree/data)" = second && ln -s tree/data link`, "interrupted"},
		{`test "$(cat tree/data)" = second && test ! -L link && exit 7`, "failed"},
		{`echo partial > tree/data && sleep 45`, "interrupted"},
	} {
		generation := strconv.Itoa(1 + i*2)
		attempt = unique("attempt_")
		f.mu.Lock()
		f.offer.AttemptID, f.offer.RunID = attempt, unique("run_")
		f.offer.LeaseUntil = time.Now().UTC().Add(leaseSpan)
		f.offer.VolumeID = json.RawMessage(`"volume"`)
		f.offer.Generation, _ = json.Marshal(generation)
		if head != "" {
			f.offer.Head, _ = json.Marshal(head)
		}
		f.cmd = []string{"/bin/sh", "-c", tc.script}
		f.jobID = ""
		f.claimed, f.consumed, f.closed, f.fenced, f.stop = false, false, false, false, false
		f.mu.Unlock()
		if child == nil {
			child = launch()
		}
		if i == 4 {
			wait(func() bool { return f.count("started") == i+1 })
			e := journalEntry(t, c, attempt)
			if e.Phase != launched || d.checkScratch(ctx, c.NodeID, &e) != nil {
				t.Fatal("missing live scratch")
			}
			if child.Process.Kill() != nil || child.Wait() == nil {
				t.Fatal("process interruption failed")
			}
			child = launch()
		}
		e := waitCleaned()
		if !e.valid(c.NodeID) || e.VolumeGeneration != generation || e.VolumeID != "volume" || e.Head != head ||
			e.Completion.Outcome != tc.outcome || e.ContainerID == "" || e.StageID == "" {
			t.Fatalf("generation %s outcome %s, stage %t workload %t, started %d published %d",
				generation, e.Completion.Outcome, e.StageID != "", e.ContainerID != "", f.count("started"), f.count("publishVolume"))
		}
		if ids, err := d.Inventory(ctx, c.NodeID); err != nil || len(ids) != 0 || d.checkScratch(ctx, c.NodeID, nil) != nil {
			t.Fatal("scratch survived cleanup")
		}
		if i == 0 {
			// Reopen a cleaned, parked slot. Never rerun or republish.
			if child.Process.Signal(syscall.SIGTERM) != nil || child.Wait() != nil {
				t.Fatal("node shutdown failed")
			}
			child = launch()
		}
		wait(func() bool {
			f.mu.Lock()
			defer f.mu.Unlock()
			return f.inventory.Storage && len(f.inventory.Attempts) == 1 &&
				f.inventory.Attempts[0] == (active{AttemptID: attempt, Generation: generation})
		})
		f.mu.Lock()
		current := f.volumeHead
		f.mu.Unlock()
		if tc.outcome == "succeeded" {
			if current == head || current != e.CandidateHead || e.PublishedRevision == "" {
				t.Fatal("unconfirmed publication")
			}
		} else if head != current || e.CandidateHead != "" || e.PublishedRevision != "" {
			t.Fatal("unexpected publication")
		}
		head = current
		if f.count("finish") != i || f.count("started") != i+1 || f.count("publishVolume") != min(i+1, 2) {
			t.Fatal("early finish or replay")
		}
		out, err := store("verify", "-state-dir", c.StateDir, "-attempt-id", attempt, "-volume-id", "volume",
			"-generation", generation, "-head", head).Output()
		var evidence struct {
			ConfirmedHead string
			ManualFence   struct{ AttemptID, VolumeID, Generation, ProjectID, Method, Receipt string }
		}
		if err != nil || json.Unmarshal(out, &evidence) != nil || evidence.ConfirmedHead != head {
			t.Fatal("independent verifier failed")
		}
		proof := evidence.ManualFence
		if proof.AttemptID != attempt || proof.VolumeID != "volume" || proof.ProjectID != c.volumeProject ||
			proof.Generation != generation || proof.Method != "storage_revoked" || !digest.MatchString(proof.Receipt) {
			t.Fatal("incorrect fence evidence")
		}
		f.mu.Lock()
		f.fenced, f.stop = true, true
		f.mu.Unlock()
		wait(func() bool { return journalEntry(t, c, attempt).Phase == settled })
		if (<-f.final).Outcome != tc.outcome {
			t.Fatal("wrong terminal state")
		}
		t.Logf("generation %s %s, confirmed %s, independent verifier %s", generation, tc.outcome, head, proof.Receipt)
	}
	// A stale scheduler offer with fresh IDs cannot consume a locally
	// retired generation. There is deliberately no operator proof here.
	attempt = unique("attempt_")
	f.mu.Lock()
	f.offer.AttemptID, f.offer.RunID = attempt, unique("run_")
	f.offer.LeaseUntil = time.Now().UTC().Add(leaseSpan)
	f.cmd = []string{"/bin/true"}
	f.jobID = ""
	f.claimed, f.consumed, f.closed, f.fenced, f.stop = false, false, false, false, false
	f.mu.Unlock()
	e := waitCleaned()
	if e.VolumeGeneration != "9" || e.ContainerID != "" || e.StageID == "" || e.Completion.Outcome != "interrupted" ||
		f.count("started") != 5 || f.count("finish") != 5 || f.count("publishVolume") != 2 {
		t.Fatal("retired generation admitted")
	}
	if ids, err := d.Inventory(ctx, c.NodeID); err != nil || len(ids) != 0 || d.checkScratch(ctx, c.NodeID, nil) != nil {
		t.Fatal("unverified stale checkout cleanup")
	}
	t.Log("reused generation refused before workload creation, cleanup remains parked")
	if child.Process.Signal(syscall.SIGTERM) != nil || child.Wait() != nil {
		t.Fatal("node shutdown failed")
	}
}

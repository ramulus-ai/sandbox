// SPDX-License-Identifier: AGPL-3.0-only

package nodestore

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func require(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func private(t *testing.T) string {
	t.Helper()
	p, err := filepath.EvalSymlinks(t.TempDir())
	require(t, err)
	require(t, os.Chmod(p, 0700))
	return p
}

func scope(n int) Scope {
	return Scope{"node", "project", "vol", strconv.Itoa(n), "run_" + strconv.Itoa(n), "attempt_" + strconv.Itoa(n), fmt.Sprintf("job_%032x", n)}
}

func store(t *testing.T) *Store {
	t.Helper()
	root := private(t)
	require(t, Init(root, "node", "project", "local"))
	return reopen(t, root)
}

func reopen(t *testing.T, path string) *Store {
	t.Helper()
	s, err := Open(path)
	require(t, err)
	require(t, s.Check(t.Context(), "node"))
	return s
}

func tree(t *testing.T) []byte {
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	require(t, w.WriteHeader(&tar.Header{Name: "src/", Typeflag: tar.TypeDir, Mode: 0755}))
	require(t, w.WriteHeader(&tar.Header{Name: "src/文件", Size: 4, Mode: 0644, Uid: 1234}))
	_, err := w.Write([]byte("a\x00bc"))
	require(t, err)
	require(t, w.WriteHeader(&tar.Header{Name: "run", Mode: 0755}))
	require(t, w.Close())
	return buf.Bytes()
}

func candidate(t *testing.T, s *Store, a Scope) string {
	t.Helper()
	var empty bytes.Buffer
	require(t, s.Checkout(t.Context(), a, "", &empty))
	if empty.Len() != 1024 || !bytes.Equal(empty.Bytes(), make([]byte, 1024)) {
		t.Fatal("invalid initial tree")
	}
	head, err := s.Snapshot(t.Context(), a, bytes.NewReader(tree(t)))
	require(t, err)
	if !digest.MatchString(head) {
		t.Fatal(head)
	}
	return head
}

func TestDurableGenerationAndImmutableHead(t *testing.T) {
	s := store(t)
	a := scope(1)
	head := candidate(t, s, a)
	s = reopen(t, s.root)
	ctx := t.Context()
	if _, err := s.Snapshot(ctx, a, bytes.NewReader(tree(t))); !errors.Is(err, ErrGeneration) {
		t.Fatal(err)
	}
	if err := s.Checkout(ctx, scope(3), head, io.Discard); !errors.Is(err, ErrGeneration) {
		t.Fatal("accepted missing removal", err)
	}
	j, q := receipt(t, a, head)
	evidence, err := s.verify(ctx, q, absent)
	require(t, err)
	if evidence.Fence.Method != "storage_revoked" || evidence.Fence.Generation != "1" || evidence.Fence.AttemptID != a.AttemptID ||
		!digest.MatchString(evidence.Fence.Receipt) || evidence.Confirmed != head || evidence.Scratch != j.scratch() {
		t.Fatal(evidence)
	}
	s = reopen(t, s.root)
	again, err := s.verify(ctx, q, absent)
	require(t, err)
	if again.Fence != evidence.Fence {
		t.Fatal("unstable proof")
	}
	for _, h := range []string{"", "sha256:" + strings.Repeat("b", 64)} {
		if err := s.Checkout(ctx, scope(3), h, io.Discard); !errors.Is(err, ErrBinding) {
			t.Fatal("wrong head accepted", err)
		}
	}
	if err := s.Checkout(ctx, a, head, io.Discard); !errors.Is(err, ErrGeneration) {
		t.Fatal("stale checkout", err)
	}
	var b bytes.Buffer
	require(t, s.Checkout(ctx, scope(3), head, &b))
	tr := tar.NewReader(&b)
	for i, name := range []string{"src/", "src/文件", "run"} {
		h, err := tr.Next()
		require(t, err)
		if h.Name != name || h.Uid != 65534 || h.Gid != 65534 || h.Mode != []int64{0700, 0600, 0700}[i] {
			t.Fatal(h)
		}
		data, err := io.ReadAll(tr)
		require(t, err)
		if i == 1 && string(data) != "a\x00bc" {
			t.Fatal("file changed")
		}
	}
	if _, err := tr.Next(); err != io.EOF {
		t.Fatal(err)
	}
	// A process restart preserves the consumed generation. The same stored
	// content may be reused without replacing the original object.
	s = reopen(t, s.root)
	file := filepath.Join(s.root, objectName(head))
	before, err := os.Lstat(file)
	require(t, err)
	if _, err := s.Snapshot(ctx, a, bytes.NewReader(tree(t))); !errors.Is(err, ErrGeneration) {
		t.Fatal(err)
	}
	next, err := s.Snapshot(ctx, scope(3), bytes.NewReader(tree(t)))
	require(t, err)
	after, err := os.Lstat(file)
	require(t, err)
	if head != next || before.Mode() != 0400 || !os.SameFile(before, after) {
		t.Fatal("overwrote object")
	}
	if _, err := s.verify(ctx, q, absent); err == nil {
		t.Fatal("old proof replayed after next grant")
	}
}

func TestScopeAndGeneration(t *testing.T) {
	s := store(t)
	a := scope(2)
	if s.ProjectID() != "project" || s.Location() != "local" || s.Check(t.Context(), "other") == nil {
		t.Fatal("identity")
	}
	for _, change := range []func(*Scope){
		func(x *Scope) { x.ProjectID = "other" }, func(x *Scope) { x.NodeID = "other" }, func(x *Scope) { x.RunID = ".." },
		func(x *Scope) { x.AttemptID = "a/b" }, func(x *Scope) { x.JobID = "job" }, func(x *Scope) { x.VolumeID = "../a" },
	} {
		x := a
		change(&x)
		if s.Checkout(t.Context(), x, "", io.Discard) == nil {
			t.Fatal(x)
		}
	}
	for _, g := range []string{"", "0", "01", "-1", "+1", " 1", "9223372036854775808", "../1"} {
		x := a
		x.Generation = g
		if s.Checkout(t.Context(), x, "", io.Discard) == nil {
			t.Fatal(g)
		}
	}
	require(t, s.Checkout(t.Context(), a, "", io.Discard))
	for _, f := range []func(*Scope){
		func(x *Scope) { x.VolumeID = "other" }, func(x *Scope) { x.ProjectID = "another" }, func(x *Scope) { x.NodeID = "other" },
		func(x *Scope) { x.RunID = "other" }, func(x *Scope) { x.AttemptID = "other" }, func(x *Scope) { x.Generation = "1" },
		func(x *Scope) { x.JobID = scope(3).JobID },
	} {
		x := a
		f(&x)
		if h, err := s.Snapshot(t.Context(), x, bytes.NewReader(tree(t))); err == nil || h != "" {
			t.Fatal(x)
		}
	}
	head, err := s.Snapshot(t.Context(), a, bytes.NewReader(tree(t)))
	require(t, err)
	x := scope(4)
	x.VolumeID = "other"
	if s.Checkout(t.Context(), x, head, io.Discard) == nil {
		t.Fatal("cross-volume head")
	}
	other := candidate(t, s, x)
	if other == head {
		t.Fatal("digest missing volume binding")
	}
}

func TestChangedObjectNeverEmitsBytes(t *testing.T) {
	for _, kind := range []string{"digest", "symlink", "hardlink", "missing", "foreign volume"} {
		t.Run(kind, func(t *testing.T) {
			s := store(t)
			head := candidate(t, s, scope(2))
			_, q := receipt(t, scope(2), head)
			_, err := s.verify(t.Context(), q, absent)
			require(t, err)
			name := filepath.Join(s.root, objectName(head))
			backup := filepath.Join(s.root, "other")
			switch kind {
			case "digest":
				data, err := os.ReadFile(name)
				require(t, err)
				i := bytes.Index(data, []byte("a\x00bc"))
				if i < 0 {
					t.Fatal("missing data")
				}
				data[i] = 'z'
				require(t, os.Remove(name))
				require(t, os.WriteFile(name, data, 0400))
			case "symlink":
				require(t, os.Rename(name, backup))
				require(t, os.Symlink(backup, name))
			case "hardlink":
				require(t, os.Link(name, backup))
			case "missing":
				require(t, os.Remove(name))
			case "foreign volume":
				a := scope(5)
				a.VolumeID = "second"
				other := candidate(t, s, a)
				require(t, os.Rename(filepath.Join(s.root, objectName(other)), name))
			}
			var out bytes.Buffer
			if s.Checkout(t.Context(), scope(4), head, &out) == nil || out.Len() != 0 {
				t.Fatal("released unchecked bytes")
			}
		})
	}
}

func TestNoAdoptionOrClobber(t *testing.T) {
	dir := private(t)
	if _, err := Open(dir); err == nil {
		t.Fatal("implicit init")
	}
	stale := filepath.Join(dir, "scratch")
	require(t, os.WriteFile(stale, []byte("preserve"), 0600))
	if Init(dir, "node", "project", "local") == nil {
		t.Fatal("adopted nonempty root")
	}
	if data, _ := os.ReadFile(stale); string(data) != "preserve" {
		t.Fatal("deleted unknown scratch")
	}
	s := store(t)
	if Init(s.root, "other", "project", "local") == nil {
		t.Fatal("reset identity")
	}
	alias := filepath.Join(private(t), "alias")
	require(t, os.Symlink(s.root, alias))
	if _, err := Open(alias); err == nil {
		t.Fatal("accepted symlinked root")
	}
	require(t, os.Chmod(s.root, 0755))
	if _, err := Open(s.root); err == nil {
		t.Fatal("accepted public root")
	}
	require(t, os.Chmod(s.root, 0700))
	foreign := filepath.Join(s.root, "old-node-scratch")
	require(t, os.Mkdir(foreign, 0700))
	if _, err := Open(s.root); err == nil {
		t.Fatal("adopted old scratch")
	}
	require(t, os.Remove(foreign))
	p := filepath.Join(s.root, pending)
	require(t, os.WriteFile(p, []byte("prior writer"), 0600))
	if _, err := Open(s.root); err == nil {
		t.Fatal("adopted interrupted write")
	}
	if data, _ := os.ReadFile(p); string(data) != "prior writer" {
		t.Fatal("removed interrupted write")
	}
	other := store(t)
	replace := filepath.Join(filepath.Dir(other.root), "old-store")
	require(t, os.Rename(other.root, replace))
	t.Cleanup(func() { _ = os.RemoveAll(replace) })
	require(t, os.Mkdir(other.root, 0700))
	require(t, Init(other.root, "node", "project", "local"))
	if other.Check(t.Context(), "node") == nil {
		t.Fatal("accepted replaced store")
	}
}

func TestLockAndFailedCheckout(t *testing.T) {
	s := store(t)
	d, err := locked(s.root)
	require(t, err)
	if err := s.Checkout(t.Context(), scope(1), "", io.Discard); !errors.Is(err, ErrBusy) {
		t.Fatal("overlapping writer", err)
	}
	d.close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := s.Checkout(ctx, scope(1), "", io.Discard); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if s.Checkout(t.Context(), scope(1), "", badWriter{}) == nil {
		t.Fatal("accepted short write")
	}
	s = reopen(t, s.root)
	if _, err := s.Snapshot(t.Context(), scope(1), bytes.NewReader(tree(t))); err == nil {
		t.Fatal("snapshot after failed checkout")
	}
	if s.Checkout(t.Context(), scope(1), "", io.Discard) == nil {
		t.Fatal("retried consumed grant")
	}
}

type badWriter struct{}

func (badWriter) Write(b []byte) (int, error) { return 0, io.ErrShortWrite }

func TestRestartCannotAdoptScratch(t *testing.T) {
	const child = "SANDBOX_STORE_RESTART_FIXTURE"
	if root := os.Getenv(child); root != "" {
		s := reopen(t, root)
		if _, err := s.Snapshot(t.Context(), scope(1), bytes.NewReader(tree(t))); !errors.Is(err, ErrGeneration) {
			t.Fatal("new process adopted an old checkout", err)
		}
		return
	}
	s := store(t)
	require(t, s.Checkout(t.Context(), scope(1), "", io.Discard))
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestRestartCannotAdoptScratch$")
	cmd.Env = []string{child + "=" + s.root, "TMPDIR=" + os.TempDir(), "GOMAXPROCS=2"}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, output)
	}
	j, q := receipt(t, scope(1), "")
	j.Completion.Outcome = "interrupted"
	journal(t, q, j)
	_, err := s.verify(t.Context(), q, absent)
	require(t, err)
	if _, err = s.Snapshot(t.Context(), scope(1), bytes.NewReader(tree(t))); !errors.Is(err, ErrGeneration) {
		t.Fatal("old process wrote after retirement", err)
	}
}

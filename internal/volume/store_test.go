// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

const (
	volID  = "vol_0123456789abcdef0123456789abcdef"
	envID  = "env_fedcba9876543210fedcba9876543210"
	snapID = "snap_123456789abcdef0123456789abcdef0"
)

func newStore(t *testing.T) Store {
	t.Helper()
	base := t.TempDir()
	return Store{
		Root:       filepath.Join(base, "volumes"),
		BackupRoot: filepath.Join(base, "backups"),
		Key:        bytes.Repeat([]byte{0x2a}, 32),
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantError(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Fatal("unexpected success")
	}
}

func read(t *testing.T, s Store, id, name string) string {
	t.Helper()
	f, err := s.Open(id, name)
	must(t, err)
	defer f.Close()
	b, err := io.ReadAll(f)
	must(t, err)
	return string(b)
}

func checkMode(t *testing.T, name string, want fs.FileMode) {
	t.Helper()
	info, err := os.Lstat(name)
	must(t, err)
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%q mode = %o, want %o", name, got, want)
	}
}

func children(t *testing.T, dir string, want ...string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	must(t, err)
	var got []string
	for _, e := range entries {
		got = append(got, e.Name())
	}
	if !slices.Equal(got, want) {
		t.Fatalf("%s children = %q, want %q", dir, got, want)
	}
}

func TestLifecycle(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	if err := s.Create(volID); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("duplicate create = %v", err)
	}
	files, err := s.List(volID)
	must(t, err)
	if files == nil || len(files) != 0 {
		t.Fatalf("empty list = %#v", files)
	}
	must(t, s.Put(volID, "sub/未提交.txt", strings.NewReader("abc")))
	must(t, s.Put(volID, ".git/HEAD", strings.NewReader("defg")))
	must(t, s.Put(volID, "empty", strings.NewReader("")))
	files, err = s.List(volID)
	must(t, err)
	want := []Entry{{".git/HEAD", 4}, {"empty", 0}, {"sub/未提交.txt", 3}}
	if !slices.Equal(files, want) {
		t.Fatalf("list = %v, want %v", files, want)
	}
	size, err := s.Usage(volID)
	must(t, err)
	if size != 7 {
		t.Fatalf("usage = %d", size)
	}
	held, err := s.Open(volID, ".git/HEAD")
	must(t, err)
	defer held.Close()
	must(t, os.Chmod(filepath.Join(s.Path(volID), ".git/HEAD"), 0750))
	must(t, s.Put(volID, ".git/HEAD", strings.NewReader("changed")))
	old, err := io.ReadAll(held)
	must(t, err)
	if string(old) != "defg" || read(t, s, volID, ".git/HEAD") != "changed" {
		t.Fatal("overwrite did not replace the inode atomically")
	}
	checkMode(t, filepath.Join(s.Path(volID), ".git/HEAD"), 0750)
	must(t, os.Chmod(filepath.Join(s.Path(volID), "sub"), 0500))
	must(t, s.Delete(volID))
	children(t, s.Root)
	_, err = s.List(volID)
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("list after delete = %v", err)
	}
}

type readFunc func([]byte) (int, error)

func (fn readFunc) Read(p []byte) (int, error) { return fn(p) }

func TestUploadQuotaAndFailure(t *testing.T) {
	s := newStore(t)
	s.MaxBytes = 5
	must(t, s.Create(volID))
	put := func(name, body string) error { return s.Put(volID, name, strings.NewReader(body)) }
	must(t, put("a", "abc"))
	must(t, put("b", "de"))
	must(t, put("a", "xyz"))
	must(t, put("zero", ""))
	for _, name := range []string{"a", "missing/path/to/file"} {
		if err := put(name, "1234"); !errors.Is(err, ErrLimit) {
			t.Fatalf("over quota = %v", err)
		}
	}
	must(t, put("b", ""))
	for _, name := range []string{"a", "missing/path/to/file"} {
		interrupted := readFunc(func(p []byte) (int, error) {
			children(t, s.Path(volID), "a", "b", "zero")
			return copy(p, "x"), io.ErrUnexpectedEOF
		})
		if err := s.Put(volID, name, interrupted); !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("failed upload = %v", err)
		}
	}
	if read(t, s, volID, "a") != "xyz" {
		t.Fatal("failed upload changed prior contents")
	}
	children(t, s.Path(volID), "a", "b", "zero")
	children(t, filepath.Dir(s.Path(volID)), dataDir)
	must(t, os.WriteFile(filepath.Join(s.Path(volID), "output"), []byte("task"), 0600))
	n, err := s.Usage(volID)
	must(t, err)
	if n != 7 {
		t.Fatal("task output excluded from usage")
	}
	must(t, put("output", "ok"))
}

func TestIDsAndNames(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(envID))
	for _, bad := range []string{"", ".", "..", snapID, "vol_x", volID + "/x", "ENV_" + envID[4:], "env_" + strings.Repeat("g", 32), "../" + volID} {
		if s.Path(bad) != "" {
			t.Fatalf("path for invalid ID %q", bad)
		}
		wantError(t, s.Create(bad))
		wantError(t, s.Put(bad, "file", strings.NewReader("x")))
		wantError(t, s.Delete(bad))
	}
	for _, bad := range []string{
		"", ".", "..", "/", "/abs", "../x", "a/../b", "a/./b", "a//b", "a/", "a\\b", "C:/x",
		"\x00", "\xff", "dir/\n", strings.Repeat("x", 256), strings.Repeat("a/", maxDepth) + "b",
	} {
		if err := s.Put(envID, bad, strings.NewReader("x")); !errors.Is(err, ErrUnsafe) {
			t.Errorf("Put(%q) = %v", bad, err)
		}
		_, err := s.Open(envID, bad)
		if !errors.Is(err, ErrUnsafe) {
			t.Errorf("Open(%q) = %v", bad, err)
		}
	}
	children(t, s.Path(envID))
}

func TestRejectLinksAndSpecialFiles(t *testing.T) {
	for _, kind := range []string{"internal", "external", "directory", "hardlink", "fifo"} {
		t.Run(kind, func(t *testing.T) {
			s := newStore(t)
			must(t, s.Create(volID))
			must(t, s.Put(volID, "nested/a", strings.NewReader("inside")))
			outside := filepath.Join(t.TempDir(), "a")
			must(t, os.WriteFile(outside, []byte("outside"), 0600))
			bad := filepath.Join(s.Path(volID), "bad")
			name := "bad"
			switch kind {
			case "internal":
				must(t, os.Symlink("nested/a", bad))
			case "external":
				must(t, os.Symlink(outside, bad))
			case "directory":
				must(t, os.Symlink("nested", bad))
				name += "/a"
			case "hardlink":
				must(t, os.Link(outside, bad))
			case "fifo":
				must(t, syscall.Mkfifo(bad, 0600))
			}
			_, err := s.Open(volID, name)
			wantError(t, err)
			wantError(t, s.Put(volID, name, strings.NewReader("x")))
			_, err = s.List(volID)
			wantError(t, err)
			_, err = s.Usage(volID)
			wantError(t, err)
			wantError(t, s.Export(t.Context(), volID, io.Discard))
			wantError(t, s.Snapshot(t.Context(), volID, snapID))
			children(t, s.BackupRoot)
			must(t, s.Delete(volID))
			b, err := os.ReadFile(outside)
			must(t, err)
			if string(b) != "outside" {
				t.Fatal("external file changed")
			}
		})
	}
}

func TestVolumeAlias(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "v", strings.NewReader("original")))
	must(t, os.Symlink(volID, filepath.Join(s.Root, envID)))
	_, err := s.Open(envID, "v")
	wantError(t, err)
	wantError(t, s.Put(envID, "v", strings.NewReader("new")))
	wantError(t, s.Delete(envID))
	if read(t, s, volID, "v") != "original" {
		t.Fatal("alias changed volume")
	}
}

func TestDirectoryBatches(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	for i := range 300 {
		name := filepath.Join(s.Path(volID), fmt.Sprintf("file-%03d", i))
		must(t, os.WriteFile(name, nil, 0600))
	}
	files, err := s.List(volID)
	must(t, err)
	if len(files) != 300 || files[299].Path != "file-299" {
		t.Fatalf("unexpected list with %d entries", len(files))
	}
	must(t, s.Delete(volID))
	children(t, s.Root)
}

func TestChangedUploadParent(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "a/old", strings.NewReader("original")))
	must(t, s.Put(volID, "b/old", strings.NewReader("other")))
	root := s.Path(volID)
	err := s.Put(volID, "a/new", readFunc(func(p []byte) (int, error) {
		must(t, os.Rename(filepath.Join(root, "a"), filepath.Join(root, "saved")))
		must(t, os.Symlink("b", filepath.Join(root, "a")))
		return copy(p, "x"), io.EOF
	}))
	wantError(t, err)
	children(t, filepath.Join(root, "b"), "old")
	children(t, filepath.Dir(root), dataDir)
}

// Stop a real writer after it has written private bytes and before publish.
// Reopening the volume must expose only the last committed generation.
func TestInterruptedUpload(t *testing.T) {
	const marker = "VOLUME_TEST_ABORT_ROOT"
	if root := os.Getenv(marker); root != "" {
		s := Store{Root: root}
		abort := readFunc(func([]byte) (int, error) {
			os.Exit(73)
			return 0, io.EOF
		})
		t.Fatal(s.Put(volID, "report", io.MultiReader(strings.NewReader("partial"), abort)))
	}
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "report", strings.NewReader("original")))
	exe, err := os.Executable()
	must(t, err)
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestInterruptedUpload$")
	cmd.Env = []string{marker + "=" + s.Root, "TMPDIR=" + os.TempDir()}
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 73 {
		t.Fatalf("interrupted writer = %v (%s)", err, out)
	}
	reopened := Store{Root: s.Root}
	children(t, reopened.Path(volID), "report")
	if read(t, reopened, volID, "report") != "original" {
		t.Fatal("partial upload visible after restart")
	}
	must(t, reopened.Put(volID, "report", strings.NewReader("retry")))
	if read(t, reopened, volID, "report") != "retry" {
		t.Fatal("retry after interrupted upload failed")
	}
	must(t, reopened.Delete(volID))
	children(t, reopened.Root)
}

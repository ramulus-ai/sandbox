// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
	"time"
)

const otherSnap = "snap_00000000000000000000000000000000"

func export(t *testing.T, s Store, id string) []byte {
	t.Helper()
	var b bytes.Buffer
	must(t, s.Export(t.Context(), id, &b))
	return b.Bytes()
}

func TestPortableArchive(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, ".git/HEAD", strings.NewReader("ref: refs/heads/test")))
	must(t, s.Put(volID, "empty", strings.NewReader("")))
	body := strings.Repeat("0123456789abcdef", 2*blockSize/16+1)
	must(t, s.Put(volID, "s/独立.sh", strings.NewReader(body)))
	root := s.Path(volID)
	must(t, os.Mkdir(filepath.Join(root, "s/empty dir"), 0700))
	must(t, os.Chmod(filepath.Join(root, "s/独立.sh"), 0751))
	stamp := time.Unix(1700000000, 0)
	must(t, os.Chtimes(filepath.Join(root, "s/独立.sh"), stamp, stamp))
	must(t, os.Chmod(filepath.Join(root, "s"), 0550))
	must(t, os.Chtimes(filepath.Join(root, "s"), stamp, stamp))
	blob := export(t, s, volID)
	if bytes.Equal(blob, export(t, s, volID)) {
		t.Fatal("repeated exports were identical")
	}
	for _, plaintext := range []string{".git/HEAD", "ref: refs/heads/test", "独立.sh", body[:32]} {
		if bytes.Contains(blob, []byte(plaintext)) {
			t.Fatal("plaintext in export")
		}
	}
	must(t, s.Delete(volID))

	dest := newStore(t)
	dest.BackupRoot = ""
	dest.MaxBytes = int64(len(body) + len("ref: refs/heads/test"))
	must(t, dest.Import(t.Context(), envID, iotest.HalfReader(bytes.NewReader(blob))))
	if read(t, dest, envID, "s/独立.sh") != body || read(t, dest, envID, "empty") != "" ||
		read(t, dest, envID, ".git/HEAD") != "ref: refs/heads/test" {
		t.Fatal("portable file contents did not round-trip")
	}
	dir := dest.Path(envID)
	children(t, filepath.Join(dir, "s/empty dir"))
	checkMode(t, filepath.Join(dir, "s"), 0550)
	checkMode(t, filepath.Join(dir, "s/独立.sh"), 0751)
	for _, name := range []string{"s", "s/独立.sh"} {
		info, err := os.Stat(filepath.Join(dir, name))
		must(t, err)
		if !info.ModTime().Equal(stamp) {
			t.Fatalf("%s modification time was not preserved", name)
		}
	}
	if err := dest.Import(t.Context(), envID, bytes.NewReader(blob)); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("duplicate import = %v", err)
	}
	must(t, dest.Delete(envID))
}

func TestSnapshotRecovery(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "note", strings.NewReader("uncommitted changes")))
	must(t, s.Snapshot(ctx, volID, snapID))
	snap := filepath.Join(s.BackupRoot, snapID)
	checkMode(t, snap, 0600)
	blob, err := os.ReadFile(snap)
	must(t, err)
	if bytes.Contains(blob, []byte("uncommitted changes")) {
		t.Fatal("plaintext in snapshot")
	}
	must(t, s.Put(volID, "note", strings.NewReader("newer contents")))
	if err := s.Snapshot(ctx, volID, snapID); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("overwrote snapshot: %v", err)
	}
	if err := s.Restore(ctx, snapID, volID); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("restored over existing volume: %v", err)
	}
	if read(t, s, volID, "note") != "newer contents" {
		t.Fatal("restore changed existing volume")
	}
	must(t, s.Delete(volID))
	must(t, os.Remove(s.Root))

	// Recover with only the ciphertext and key, in a new directory.
	dest := newStore(t)
	must(t, os.Rename(s.BackupRoot, dest.BackupRoot))
	must(t, dest.Restore(ctx, snapID, envID))
	if read(t, dest, envID, "note") != "uncommitted changes" {
		t.Fatal("recovery did not use the saved generation")
	}
	other := filepath.Join(dest.BackupRoot, otherSnap)
	must(t, os.WriteFile(other, blob, 0600))
	wantError(t, dest.Restore(ctx, otherSnap, volID))
	wantError(t, dest.Import(ctx, volID, bytes.NewReader(blob)))
	must(t, os.WriteFile(other, export(t, dest, envID), 0600))
	wantError(t, dest.Restore(ctx, otherSnap, volID))
	must(t, dest.DeleteSnapshot(otherSnap))
	blob[len(blob)-1] ^= 1
	must(t, os.WriteFile(filepath.Join(dest.BackupRoot, snapID), blob, 0600))
	wantError(t, dest.Restore(ctx, snapID, volID))
	children(t, dest.Root, envID)
	must(t, dest.DeleteSnapshot(snapID))
	children(t, dest.BackupRoot)
	wantError(t, dest.Restore(ctx, snapID, volID))
}

func TestInvalidBackupLocationAndID(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	must(t, s.Create(volID))
	for _, id := range []string{"", envID, volID, "../" + snapID, snapID + "!", "snap_a"} {
		wantError(t, s.Snapshot(ctx, volID, id))
		wantError(t, s.Restore(ctx, id, envID))
		wantError(t, s.DeleteSnapshot(id))
	}
	alias := filepath.Join(t.TempDir(), "alias")
	must(t, os.Symlink(s.Root, alias))
	for _, loc := range []string{"", s.Root, filepath.Dir(s.Root), filepath.Join(s.Path(volID), "backup"), filepath.Join(alias, "backup")} {
		store := s
		store.BackupRoot = loc
		wantError(t, store.Snapshot(ctx, volID, snapID))
	}
	children(t, s.Root, volID)
	children(t, s.Path(volID))
	// A link can jump directly into an existing descendant. None of its
	// lexical ancestors are the volume root.
	must(t, os.Mkdir(filepath.Join(s.Path(volID), "existing"), 0700))
	deep := filepath.Join(t.TempDir(), "deep")
	must(t, os.Symlink(s.Path(volID), deep))
	misconfigured := s
	misconfigured.BackupRoot = filepath.Join(deep, "existing")
	must(t, os.WriteFile(filepath.Join(s.Path(volID), "existing", snapID), []byte("user file"), 0600))
	wantError(t, misconfigured.DeleteSnapshot(snapID))
	children(t, filepath.Join(s.Path(volID), "existing"), snapID)
	must(t, s.Snapshot(ctx, volID, snapID))
	link := filepath.Join(s.BackupRoot, otherSnap)
	must(t, os.Symlink(snapID, link))
	wantError(t, s.Restore(ctx, otherSnap, envID))
	wantError(t, s.DeleteSnapshot(otherSnap))
	must(t, os.Remove(link))
	must(t, os.Link(filepath.Join(s.BackupRoot, snapID), link))
	wantError(t, s.Restore(ctx, snapID, envID))
	wantError(t, s.DeleteSnapshot(snapID))
}

func TestRejectCorruptArchives(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "file", strings.NewReader(strings.Repeat("a", blockSize*2+1))))
	blob := export(t, s, volID)
	reject := func(b []byte) {
		t.Helper()
		wantError(t, s.Import(t.Context(), envID, bytes.NewReader(b)))
		children(t, s.Root, volID)
	}
	for _, off := range []int{0, len(magic), 40, 43, 99, len(blob) / 2, len(blob) - 30, len(blob) - 1} {
		reject(blob[:off])
		b := bytes.Clone(blob)
		b[off] ^= 0x40
		reject(b)
	}
	reject(append(bytes.Clone(blob), 0))
	reject(append(bytes.Clone(blob), blob...))
	// Swap two valid full-size records, then try duplicating the first.
	const tagAndNonce = 28
	const start = len(magic) + saltSize + 2 + headerSize + len("file") + tagAndNonce
	const stride = blockSize + tagAndNonce
	b := bytes.Clone(blob)
	copy(b[start:start+stride], blob[start+stride:start+2*stride])
	copy(b[start+stride:start+2*stride], blob[start:start+stride])
	reject(b)
	copy(b[start:start+stride], blob[start:start+stride])
	reject(b)
	// Splice an authenticated record from another export of the same file.
	copy(b[start:start+stride], export(t, s, volID)[start:start+stride])
	reject(b)
	for _, key := range [][]byte{nil, make([]byte, 31), make([]byte, 33), make([]byte, 32)} {
		s.Key = key
		reject(blob)
		if len(key) != 32 {
			wantError(t, s.Export(t.Context(), volID, io.Discard))
			wantError(t, s.Snapshot(t.Context(), volID, snapID))
		}
	}
	children(t, s.BackupRoot)
}

func TestArchiveLimits(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "a", strings.NewReader("abc")))
	must(t, s.Put(volID, "b", strings.NewReader("def")))
	blob := export(t, s, volID)
	must(t, s.Snapshot(t.Context(), volID, snapID))
	s.MaxBytes = 5
	for _, err := range []error{
		s.Export(t.Context(), volID, io.Discard),
		s.Import(t.Context(), envID, bytes.NewReader(blob)),
		s.Restore(t.Context(), snapID, envID),
		s.Snapshot(t.Context(), volID, otherSnap),
	} {
		if !errors.Is(err, ErrLimit) {
			t.Fatalf("quota error = %v", err)
		}
	}
	children(t, s.Root, volID)
	children(t, s.BackupRoot, snapID)
	for _, used := range []usage{{count: maxEntries}, {names: maxNames}, {bytes: math.MaxInt64}} {
		if !errors.Is(used.add("z", 1, math.MaxInt64), ErrLimit) {
			t.Fatal("limit bypass")
		}
	}
}

type writerFunc func([]byte) (int, error)

func (fn writerFunc) Write(p []byte) (int, error) { return fn(p) }

func TestArchiveAbort(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	must(t, s.Put(volID, "a", strings.NewReader(strings.Repeat("abcd", blockSize))))
	blob := export(t, s, volID)
	bad := writerFunc(func(p []byte) (int, error) { return len(p) - 1, nil })
	if err := s.Export(t.Context(), volID, bad); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write = %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	err := s.Export(ctx, volID, writerFunc(func(p []byte) (int, error) {
		if len(p) > blockSize {
			cancel()
		}
		return len(p), nil
	}))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled export = %v", err)
	}
	wantError(t, s.Snapshot(ctx, volID, snapID))
	wantError(t, s.Restore(ctx, snapID, envID))
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	r := bytes.NewReader(blob)
	err = s.Import(ctx, envID, readFunc(func(p []byte) (int, error) {
		if len(p) > blockSize {
			stop()
		}
		return r.Read(p)
	}))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled import = %v", err)
	}
	children(t, s.Root, volID)
}

func TestPrivateModesRegardlessOfUmask(t *testing.T) {
	// Do not run in parallel. Umask is process-global.
	s := newStore(t)
	for _, mask := range []int{0777, 0} {
		func() {
			old := syscall.Umask(mask)
			defer syscall.Umask(old)
			must(t, s.Create(volID))
			must(t, s.Put(volID, "a/b/file", strings.NewReader("x")))
			must(t, os.Chmod(filepath.Join(s.Path(volID), "a/b/file"), 0751))
			must(t, s.Snapshot(t.Context(), volID, snapID))
			must(t, s.Restore(t.Context(), snapID, envID))
			for _, id := range []string{volID, envID} {
				root := s.Path(id)
				checkMode(t, root, 0700)
				checkMode(t, filepath.Join(root, "a/b"), 0700)
				checkMode(t, filepath.Join(root, "a/b/file"), 0751)
				must(t, s.Put(id, "private", strings.NewReader("x")))
				checkMode(t, filepath.Join(root, "private"), 0600)
				must(t, s.Delete(id))
			}
			checkMode(t, s.Root, 0700)
			checkMode(t, s.BackupRoot, 0700)
			checkMode(t, filepath.Join(s.BackupRoot, snapID), 0600)
			must(t, s.DeleteSnapshot(snapID))
			must(t, os.Remove(s.Root))
			must(t, os.Remove(s.BackupRoot))
		}()
	}
}

// Use a real key and valid authentication tags to exercise the input parser
// independently of the normal producer's validation.
func TestAuthenticatedMalformedMetadata(t *testing.T) {
	s := newStore(t)
	file := header{Kind: 'f', Mode: 0600}
	for _, test := range []struct {
		h      header
		name   string
		repeat bool
	}{
		{file, "../escape", false}, {file, "/abs", false}, {file, "a//b", false},
		{file, "missing/b", false}, {file, "a", true}, {header{Kind: 'd'}, "a", true},
		{header{Kind: 's'}, "symlink", false}, {header{Kind: 'd', Size: 1}, "dir", false},
		{header{Kind: 'f', Mode: 04755}, "setuid", false}, {header{Kind: 'f', Size: -1}, "negative", false},
		{header{Kind: 'f', Size: math.MaxInt64}, "huge", false},
	} {
		var buf bytes.Buffer
		buf.WriteString(magic)
		salt := make([]byte, saltSize)
		buf.Write(salt)
		c, err := s.records("export", salt)
		must(t, err)
		for i := 0; i < 2; i++ {
			n, err := binary.Encode(c.buf, binary.BigEndian, test.h)
			must(t, err)
			n += copy(c.buf[n:], test.name)
			must(t, c.seal(&buf, n, true))
			if !test.repeat {
				break
			}
		}
		must(t, c.seal(&buf, 0, true))
		wantError(t, s.Import(t.Context(), volID, &buf))
		children(t, s.Root)
	}
}

func TestEmptyVolumeAndStalledInput(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	blob := export(t, s, volID)
	stalled := readFunc(func([]byte) (int, error) { return 0, nil })
	for _, err := range []error{
		s.Put(volID, "empty", stalled),
		s.Import(t.Context(), envID, stalled),
	} {
		if !errors.Is(err, io.ErrNoProgress) {
			t.Fatalf("stalled input = %v", err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	err := s.Import(ctx, envID, readFunc(func(p []byte) (int, error) {
		cancel()
		return copy(p, blob[:1]), nil
	}))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation within short read = %v", err)
	}
	err = s.Import(t.Context(), envID, bytes.NewReader(blob[:len(blob)-1]))
	if !errors.Is(err, ErrArchive) || !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated input = %v", err)
	}
	must(t, s.Import(t.Context(), envID, iotest.OneByteReader(bytes.NewReader(blob))))
	children(t, s.Path(envID))
}

// This fixed RSVOL001 export was encoded independently of the package using
// the synthetic test key. A round trip alone cannot detect incompatible
// changes made to both the reader and the writer.
func TestImportVersionOne(t *testing.T) {
	const fixture = "5253564f4c303031a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5" +
		"a5a5a5a5a5a5a5a5001ce75fe42763c842708b3a396dd0b47e2bc9274168b69d" +
		"d3c191cbe7b76da9dc0eeffffe269a5820b88752677549531a8c89cea759f671" +
		"01bfb0e46381f3c8bc664740e7e4a2895d1050733bd71500c47332f10603bd99" +
		"791f8f150000b1f54bc96401574891751fced2e136a3beaf831ee8caa8e3e472" +
		"71d5"
	b, err := hex.DecodeString(fixture)
	must(t, err)
	s := newStore(t)
	must(t, s.Import(t.Context(), volID, bytes.NewReader(b)))
	if read(t, s, volID, "hello") != "world\n" {
		t.Fatal("version one payload changed")
	}
	checkMode(t, filepath.Join(s.Path(volID), "hello"), 0750)
}

// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func revisionCondition(match, body string) Condition {
	return Condition{Match: match, SHA256: sha256.Sum256([]byte(body))}
}

func TestExclusiveCreation(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	root, err := s.data(volID)
	must(t, err)
	defer root.Close()
	must(t, root.WriteFile("temp", []byte("new"), 0600))
	must(t, root.WriteFile("taken", []byte("keep"), 0600))
	if err := renameExclusive(root, "temp", "taken"); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("exclusive rename to occupied path: %v", err)
	}
	if read(t, s, volID, "taken") != "keep" {
		t.Fatal("occupied path changed")
	}
	must(t, renameExclusive(root, "temp", "free"))
	if read(t, s, volID, "free") != "new" {
		t.Fatal("exclusive rename failed")
	}
}

func TestRevisionCheckedPublication(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	const name = "src/hello"
	ctx := t.Context()
	write := func(match, body string) (string, error) {
		return s.PutRevision(ctx, volID, name, strings.NewReader(body), revisionCondition(match, body))
	}
	if _, err := write("", "no"); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("missing condition: %v", err)
	}
	if _, err := write("\"missing\"", "no"); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("match missing file: %v", err)
	}
	first, err := write("*", "one")
	must(t, err)
	var got bytes.Buffer
	tag, err := s.ReadRevision(ctx, volID, name, "", &got)
	must(t, err)
	if tag != first || got.String() != "one" || !strings.HasPrefix(tag, "\"") {
		t.Fatalf("invalid representation %q %q", tag, got.String())
	}
	if _, err := write("*", "no"); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("duplicate create: %v", err)
	}
	if _, err := s.PutRevision(ctx, volID, name, strings.NewReader("bad"), revisionCondition(first, "intended")); err == nil {
		t.Fatal("unexpected staged bytes published")
	}
	if _, err := s.PutRevision(ctx, volID, name, readFunc(func([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }), revisionCondition(first, "")); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("short read: %v", err)
	}
	if read(t, s, volID, name) != "one" {
		t.Fatal("invalid writes changed file")
	}
	same, err := write(first, "one")
	must(t, err)
	if same == first {
		t.Fatal("same bytes kept stale revision after replacement")
	}
	path := filepath.Join(s.Path(volID), name)
	must(t, os.Chmod(path, 0750))
	tag, err = s.ReadRevision(ctx, volID, name, "", io.Discard)
	must(t, err)
	_, err = write(tag, "")
	must(t, err)
	checkMode(t, path, 0750)
	children(t, filepath.Dir(s.Path(volID)), dataDir)
}

func TestRevisionRechecksWhileStaging(t *testing.T) {
	for _, initial := range []string{"", "old"} {
		s := newStore(t)
		must(t, s.Create(volID))
		match := "*"
		if initial != "" {
			must(t, s.Put(volID, "file", strings.NewReader(initial)))
			var err error
			match, err = s.ReadRevision(t.Context(), volID, "file", "", io.Discard)
			must(t, err)
		}
		r := readFunc(func(p []byte) (int, error) {
			must(t, os.WriteFile(filepath.Join(s.Path(volID), "file"), []byte("new"), 0600))
			return copy(p, "mine"), io.EOF
		})
		_, err := s.PutRevision(t.Context(), volID, "file", r, revisionCondition(match, "mine"))
		if !errors.Is(err, ErrPrecondition) || read(t, s, volID, "file") != "new" {
			t.Fatalf("lost competing write: %v", err)
		}
	}
}

func TestRevisionConcurrentStoreWriters(t *testing.T) {
	s := newStore(t)
	must(t, s.Create(volID))
	match := "*"
	for range 2 {
		var wg sync.WaitGroup
		results := make(chan error, 6)
		for i := 0; i < cap(results); i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, err := s.PutRevision(t.Context(), volID, "file", strings.NewReader("bytes"), revisionCondition(match, "bytes"))
				results <- err
			}()
		}
		wg.Wait()
		close(results)
		successes := 0
		for err := range results {
			if err == nil {
				successes++
			} else if !errors.Is(err, ErrPrecondition) {
				t.Fatal(err)
			}
		}
		if successes != 1 {
			t.Fatalf("committed %d competing writes", successes)
		}
		var err error
		match, err = s.ReadRevision(t.Context(), volID, "file", "", io.Discard)
		must(t, err)
	}
}

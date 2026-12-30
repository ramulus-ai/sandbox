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
	"path/filepath"
	"strings"
	"testing"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

func stream(t *testing.T, headers ...tar.Header) []byte {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for i := range headers {
		require(t, tw.WriteHeader(&headers[i]))
		if headers[i].Size != 0 {
			return b.Bytes()
		}
	}
	require(t, tw.Close())
	return b.Bytes()
}

func TestRejectUnsafeArchive(t *testing.T) {
	file := tar.Header{Name: "src"}
	dir := tar.Header{Name: "src/", Typeflag: tar.TypeDir}
	for label, headers := range map[string][]tar.Header{
		"duplicate":        {dir, dir},
		"shadow":           {file, dir},
		"child below file": {file, {Name: "src/code"}},
		"missing parent":   {{Name: "missing/code"}},
		"symlink":          {{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "target"}},
		"hard link":        {file, {Name: "link", Typeflag: tar.TypeLink, Linkname: "src"}},
		"fifo":             {{Name: "pipe", Typeflag: tar.TypeFifo}},
		"device":           {{Name: "device", Typeflag: tar.TypeChar}},
		"privileged bits":  {{Name: "elevated", Mode: 04777}},
		"xattrs":           {{Name: "metadata", Xattrs: map[string]string{"user.demo": "value"}}},
		"oversized":        {{Name: "large", Size: MaxBytes + 1}},
		"short data":       {{Name: "short", Size: 100}},
	} {
		t.Run(label, func(t *testing.T) {
			data := stream(t, headers...)
			if err := normalize(t.Context(), bytes.NewReader(data), io.Discard); err == nil {
				t.Fatal("unsafe archive accepted")
			}
		})
	}
	for _, name := range []string{".", "..", "../path", "/root", "a/../b", "a/./b", "a//b", "a:b", "a\\b", "x\nx", "a\x00b",
		strings.Repeat("a", 256), strings.Repeat("a/", 64) + "b", strings.Repeat(strings.Repeat("a", 255)+"/", 16) + "b", string([]byte{0xff})} {
		if validPath(name) {
			t.Fatalf("accepted unsafe path %q", name)
		}
	}
	valid := stream(t, file)
	for _, b := range [][]byte{nil, valid[:len(valid)-512], append(bytes.Clone(valid), 0), append(bytes.Clone(valid), valid...)} {
		if err := normalize(t.Context(), bytes.NewReader(b), io.Discard); err == nil {
			t.Fatal("invalid trailer")
		}
	}
}

type noProgress struct{}

func (noProgress) Read([]byte) (int, error) { return 0, nil }

func TestBudgetAndFailedSnapshot(t *testing.T) {
	if err := normalize(t.Context(), noProgress{}, io.Discard); !errors.Is(err, io.ErrNoProgress) {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := normalize(ctx, bytes.NewReader(tree(t)), io.Discard); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	headers := make([]tar.Header, MaxEntries+1)
	for i := range headers {
		headers[i].Name = fmt.Sprintf("file%d", i)
	}
	if err := normalize(t.Context(), bytes.NewReader(stream(t, headers...)), io.Discard); !errors.Is(err, volume.ErrLimit) {
		t.Fatal(err)
	}
	s := store(t)
	require(t, s.Checkout(t.Context(), scope(1), "", io.Discard))
	data := stream(t, tar.Header{Name: "large", Size: MaxBytes + 1})
	if head, err := s.Snapshot(t.Context(), scope(1), bytes.NewReader(data)); head != "" || !errors.Is(err, volume.ErrLimit) {
		t.Fatal(head, err)
	}
	s = reopen(t, s.root)
	if _, err := s.Snapshot(t.Context(), scope(1), bytes.NewReader(tree(t))); !errors.Is(err, ErrGeneration) {
		t.Fatal("retried interrupted snapshot")
	}
	matches, err := filepath.Glob(filepath.Join(s.root, "object-*"))
	require(t, err)
	if len(matches) > 0 {
		t.Fatal("published partial object")
	}
	if _, err := os.Lstat(filepath.Join(s.root, pending)); !os.IsNotExist(err) {
		t.Fatal("temporary remained")
	}
}
